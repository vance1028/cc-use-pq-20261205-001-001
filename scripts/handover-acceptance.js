import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer } from '../src/edge/http.js';
import { ExhibitEdge } from '../src/edge/service.js';
import { DeviceSpool } from '../src/node/spool.js';
import { Uplink } from '../src/node/uplink.js';
import { VirtualPlayback } from '../src/node/playback.js';
import { EdgeStore } from '../src/store/database.js';
import { readCredentials, readLayout } from '../src/wire/config.js';

// 两台虚拟控制器（主机 reef-panel、备机 reef-spare）的完整控制器交接演练，
// 不接入任何实际展机；覆盖网关重启、迟到回报与分支延续。
const layout = readLayout(JSON.parse(await readFile(new URL('../samples/layout.json', import.meta.url), 'utf8')));
const temp = await mkdtemp(join(tmpdir(), 'exhibit-handover-'));
const secret = () => randomBytes(25).toString('base64url');
const supervisorPrincipal = { id: 'venue-lead', role: 'supervisor', token: secret() };
const credentials = {
  operators: [supervisorPrincipal],
  devices: Object.fromEntries([...layout.devices.keys()].map(id => [id, secret()])),
};
let store;
let server;
let now = 2_000_000;
let origin;
let request = 0;
const clients = new Map();

async function closeServer() {
  if (server?.listening) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (store) {
    store.close();
    store = null;
  }
}

async function openServer() {
  store = new EdgeStore(join(temp, 'venue.sqlite'), layout.fingerprint);
  const edge = new ExhibitEdge(layout, store, () => now);
  edge.tick();
  server = createHttpServer(edge, readCredentials(credentials, layout));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function operator(path, body = undefined) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${supervisorPrincipal.token}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(body !== undefined && { 'idempotency-key': `floor-${++request}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

async function pair(id) {
  const identity = layout.devices.get(id);
  const assigned = (await operator(`/v1/devices/${id}/pair`, {
    expectedGeneration: 0, boot: `boot-${id}`,
  })).value;
  const spool = new DeviceSpool(join(temp, `${id}.sqlite`), identity);
  clients.set(id, spool);
  spool.bind({ generation: assigned.generation, boot: assigned.boot });
  return spool;
}

function link(id) {
  return new Uplink(origin, clients.get(id), credentials.devices[id]);
}

async function sample(id, data) {
  clients.get(id).sample(now, data);
  await link(id).flush();
}

async function control(id, player) {
  return link(id).controlOnce(player, () => now);
}

// 演练中按小于新鲜度窗口的节奏续报门磁与人数，模拟真实在场环境。
async function keepEnvironmentAlive() {
  await sample('reef-count', { count: 3 });
  await sample('reef-door', { closed: true });
}

async function advance(ms, players = []) {
  const step = 1_000;
  let remaining = ms;
  while (remaining > 0) {
    const jump = Math.min(step, remaining);
    now += jump;
    await keepEnvironmentAlive();
    for (const [id, player] of players) {
      await control(id, player);
    }
    remaining -= jump;
  }
}

try {
  await openServer();
  const primary = new VirtualPlayback(await pair('reef-panel'));
  const standby = new VirtualPlayback(await pair('reef-spare'));
  await pair('reef-count');
  await pair('reef-door');
  await sample('reef-count', { count: 3 });
  await sample('reef-door', { closed: true });
  await control('reef-panel', primary);
  await control('reef-spare', standby);

  const created = (await operator('/v1/zones/reef/sessions', {
    guests: 3, durationMs: 120_000, program: 'coral',
  })).value;
  assert.equal((await control('reef-panel', primary)).status, 'applied');
  const running = await operator(`/v1/sessions/${created.id}`);
  assert.equal(running.phase, 'running');
  const dueAt = running.runDueAt;

  await advance(20_000, [['reef-panel', primary]]);
  await control('reef-panel', primary);

  // 主管在场次进行中发起交接，备机预备节目与已确认进度。
  await control('reef-spare', standby);
  const prepared = (await operator(`/v1/sessions/${created.id}/handover`, {
    target: 'reef-spare', reason: '主机散热异常演练',
  })).value;
  assert.equal(prepared.phase, 'preparing');
  const prepareResult = await control('reef-spare', standby);
  assert.equal(prepareResult.status, 'applied');
  assert.equal(prepareResult.sample.data.mode, 'idle');

  // 预热期间观众分支选择仍可送达主机。
  await operator(`/v1/sessions/${created.id}/choices`, { branch: 'kelp-forest' });
  const branchResult = await control('reef-panel', primary);
  assert.equal(branchResult.status, 'applied');
  await control('reef-panel', primary);
  const withChoice = await operator(`/v1/sessions/${created.id}`);
  assert.equal(withChoice.progress.branch, 'kelp-forest');

  // 主管正式提交交接，release 指令已下发但主机回报尚未送达。
  const committed = (await operator(`/v1/sessions/${created.id}/handover/commit`, {})).value;
  assert.equal(committed.phase, 'releasing');

  // 网关恰好在“备机取到准备指令之后、主机交回输出权回报送达之前”重启，
  // 交接状态必须完整恢复，退役机的迟到回报不能重新掌握该场。
  await closeServer();
  await openServer();
  const recovered = await operator(`/v1/sessions/${created.id}`);
  assert.equal(recovered.handover.phase, 'releasing');

  // 重启后主机应用 release 并冻结画面，构成明确让出证据。
  const releaseResult = await control('reef-panel', primary);
  assert.equal(releaseResult.status, 'applied');
  assert.equal(releaseResult.sample.data.mode, 'paused');
  const resuming = await operator(`/v1/sessions/${created.id}`);
  assert.equal(resuming.handover.phase, 'resuming');
  assert.equal(['paused_confirmed', 'idle_confirmed'].includes(resuming.handover.releaseBasis), true);

  // 备机从最后确认位置接续，分支与结束时刻保持。
  const resumeResult = await control('reef-spare', standby);
  assert.equal(resumeResult.status, 'applied');
  assert.equal(resumeResult.sample.data.mode, 'running');
  assert.equal(resumeResult.sample.data.branch, 'kelp-forest');
  await control('reef-spare', standby);

  const completed = await operator(`/v1/sessions/${created.id}`);
  assert.equal(completed.handover.phase, 'completed');
  assert.equal(completed.output.deviceId, 'reef-spare');
  assert.equal(completed.runDueAt, dueAt);
  assert.equal(completed.id, created.id);

  // 主机迟到的回报无法夺权。
  const late = await control('reef-panel', primary);
  assert.notEqual(late.status, 'applied');
  assert.equal((await operator(`/v1/sessions/${created.id}`)).output.deviceId, 'reef-spare');

  // 门磁打开服从原场停场条件，停机指令落到当前输出机备机。
  now += 1_000;
  await sample('reef-door', { closed: false });  const stopping = await operator(`/v1/sessions/${created.id}`);
  assert.equal(stopping.phase, 'stopping');
  assert.equal(stopping.stop.reason, 'guard_open');
  await control('reef-spare', standby);
  const ended = await operator(`/v1/sessions/${created.id}`);
  assert.equal(ended.outcome, 'stopped');

  // 全程只有一场：观众数不翻倍，时长连续核算。
  now += 1;
  const report = await (await fetch(`${origin}/v1/handoff?from=${created.requestedAt - 1}&to=${now}&zone=reef`, {
    headers: { authorization: `Bearer ${supervisorPrincipal.token}` },
  })).json();
  assert.equal(report.totals.requested, 1);
  assert.equal(report.totals.stopped, 1);
  assert.equal(report.totals.completedGuests, 3);

  console.log(JSON.stringify({
    session: created.id,
    handoverPhases: ['preparing', 'releasing', 'resuming', 'completed'],
    outputSwitchedTo: completed.output.deviceId,
    branchKept: completed.progress.branch,
    endTimeKept: completed.runDueAt === dueAt,
    finalOutcome: ended.outcome,
    sessionsCounted: report.totals.requested,
  }));
} finally {
  await closeServer();
  for (const spool of clients.values()) {
    spool.close();
  }
  await rm(temp, { recursive: true, force: true });
}
