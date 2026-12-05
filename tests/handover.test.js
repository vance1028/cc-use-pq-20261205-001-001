import test from 'node:test';
import assert from 'node:assert/strict';
import { observer, rig, staffAction, supervisor } from './site-support.js';

const code = value => ({ code: value });

function runningDual(h) {
  h.fresh();
  const session = h.begin('reef', 2, 60_000);
  const start = h.poll('reef-panel');
  h.ack(start);
  h.frame('reef-panel', { mode: 'running', commandId: start.id, positionMs: 0 });
  const running = h.edge.session(observer, session.id);
  return { session: running, start };
}

// 推进时钟的同时补门磁与人数样本，避免环境传感器因陈旧触发与交接无关的停场。
function keepEnvironmentFresh(h) {
  h.frame('reef-count', { count: 2 });
  h.frame('reef-door', { closed: true });
}

// 以小于新鲜度窗口的步长推进，并在每步补齐环境样本。
function advanceKeepingFresh(h, ms) {
  const step = 1_000;
  let remaining = ms;
  while (remaining > 0) {
    const jump = Math.min(step, remaining);
    h.advance(jump);
    keepEnvironmentFresh(h);
    remaining -= jump;
  }
}

test('supervisor prepares the standby without disturbing the active output and commits a confirmed release', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.advance(300);
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 300 });
  // 主管在已交给观众的场次内发起交接。
  const prepared = h.edge.handover(supervisor, session.id, h.nextKey(), {
    target: 'reef-spare', reason: '主机外壳过热',
  }).value;
  assert.equal(prepared.phase, 'preparing');
  assert.equal(prepared.source, 'reef-panel');
  assert.equal(prepared.target, 'reef-spare');
  // 主机仍然持有输出权，场次身份和原定结束时刻不变。
  const live = h.edge.session(observer, session.id);
  assert.equal(live.output.deviceId, 'reef-panel');
  assert.equal(live.runDueAt, session.runDueAt);
  // 备机取到预备指令并确认，主机输出不受影响。
  const prepare = h.poll('reef-spare');
  assert.equal(prepare.action, 'prepare');
  assert.equal(prepare.positionMs, 300);
  assert.throws(() => h.edge.commitHandover(observer, session.id, h.nextKey()), code('forbidden'));
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  // 同一预备指令重复投递返回同一序号信息。
  assert.equal(h.poll('reef-panel'), null);
  const committed = h.edge.commitHandover(supervisor, session.id, h.nextKey()).value;
  assert.equal(committed.phase, 'releasing');
  const release = h.poll('reef-panel');
  assert.equal(release.action, 'release');
  assert.equal(release.positionMs, 300);
  h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', { mode: 'paused', commandId: release.id, positionMs: 300 });
  // 暂停画面本身即明确让出证据：输出已冻结，备机可以从该位置接续。
  const resuming = h.edge.session(observer, session.id).handover;
  assert.equal(resuming.phase, 'resuming');
  assert.equal(resuming.releaseBasis, 'paused_confirmed');
  const resume = h.poll('reef-spare');
  assert.equal(resume.action, 'resume');
  assert.equal(resume.positionMs, 300);
  assert.equal(resume.remainingMs, session.runDueAt - h.now);
  h.frame('reef-spare', { commandId: resume.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-spare', { mode: 'running', commandId: resume.id, positionMs: 300 });
  const done = h.edge.session(observer, session.id);
  assert.equal(done.handover.phase, 'completed');
  assert.equal(done.output.deviceId, 'reef-spare');
  assert.equal(done.runDueAt, session.runDueAt);
  assert.equal(done.progress.positionMs, 300);
  // 仍是同一场次，没有产生第二场。
  const zone = h.edge.zone(observer, 'reef');
  assert.equal(zone.currentSession.id, session.id);
  assert.equal(zone.lastSession, null);
});

test('only one player holds output at any moment and late old-binding frames never regain control', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  const release = h.poll('reef-panel');
  h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', { mode: 'idle', commandId: release.id });
  const resume = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: resume.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-spare', { mode: 'running', commandId: resume.id, positionMs: 0 });
  const done = h.edge.session(observer, session.id);
  assert.equal(done.output.deviceId, 'reef-spare');
  // 旧机恢复网络后迟到回报同一回执，只能按重放处理，输出归属不变。
  const late = h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  assert.equal(late.value.ack.status, 'repeated');
  assert.equal(h.edge.session(observer, session.id).output.deviceId, 'reef-spare');
  // 退役控制器在交接完成、未上报异常前取不到任何新指令，单一输出权不变。
  assert.equal(h.poll('reef-panel'), null);
  assert.equal(h.poll('reef-spare'), null);
  // 旧机迟到的运行样本不改变输出归属；退役机已取不到任何指令，无法重新掌握该场。
  h.frame('reef-panel', { mode: 'running', commandId: release.id, positionMs: 999 });
  const afterLate = h.edge.session(observer, session.id);
  assert.equal(afterLate.output.deviceId, 'reef-spare');
  assert.equal(h.poll('reef-panel'), null);
  // 退役机仍在输出会被登记为安全留置，交值班员现场处置。
  assert.equal(h.edge.zone(observer, 'reef').incident.reason, 'retired_controller_output');
});

test('re-pairing the old player fences it and lets the standby resume on binding evidence', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  h.poll('reef-panel');
  // 主管直接为旧机换代配对：旧绑定即刻失效，构成可确认的让出依据。
  const rebound = h.pair('reef-panel', 1, 'replacement-boot');
  assert.equal(rebound.value.generation, 2);
  const view = h.edge.session(observer, session.id).handover;
  assert.equal(view.phase, 'resuming');
  assert.equal(view.releaseBasis, 'binding_replaced');
});

test('an unconfirmed release becomes an actionable wait state and only overrides after the fence', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.advance(100);
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 100 });
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  const release = h.poll('reef-panel');
  // 旧机仍在上报运行，但 release 回报始终未到：结果不明。
  advanceKeepingFresh(h, 5_001);
  // 旧机在 release 超时点附近仍送来新鲜的运行证据。
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 110 });
  h.edge.tick();
  const waiting = h.edge.session(observer, session.id).handover;
  assert.equal(waiting.phase, 'awaiting_release');
  assert.deepEqual(waiting.actionable, ['wait_fence', 'abort']);
  assert.equal(waiting.sourceOutput.classification, 'may_still_output');
  // 围栏未过不允许强制接续。
  assert.throws(() => h.edge.forceTakeover(supervisor, session.id, h.nextKey(), staffAction),
    code('release_fence_active'));
  // 越过围栏时刻，但旧机持续送来新鲜运行证据：仍可能输出，仍不能强制接续。
  advanceKeepingFresh(h, 2_501);
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 130 });
  assert.throws(() => h.edge.forceTakeover(supervisor, session.id, h.nextKey(), staffAction),
    code('old_player_may_output'));
  // 旧机沉默超过新鲜度窗口后，最后运行证据不再可能维持输出，方可强制接续。
  advanceKeepingFresh(h, 2_501);
  const overridden = h.edge.forceTakeover(supervisor, session.id, h.nextKey(), staffAction).value;
  assert.equal(overridden.phase, 'resuming');
  assert.equal(overridden.releaseBasis, 'supervisor_override');
  assert.ok(h.edge.zone(observer, 'reef').incident);
  const resume = h.poll('reef-spare');
  assert.equal(resume.action, 'resume');
  assert.equal(resume.positionMs, 100);
});

test('an accepted branch keeps deciding playback after transfer and never replays its opening', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 120 });
  // 观众现场选择分支。
  h.edge.choose(supervisor, session.id, h.nextKey(), { branch: 'kelp-forest' });
  const branch = h.poll('reef-panel');
  assert.equal(branch.action, 'branch');
  assert.equal(branch.branch, 'kelp-forest');
  h.frame('reef-panel', { commandId: branch.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', {
    mode: 'running', commandId: branch.id, positionMs: 200, branch: 'kelp-forest',
  });
  const confirmed = h.edge.session(observer, session.id);
  assert.equal(confirmed.progress.branch, 'kelp-forest');
  assert.equal(confirmed.pendingChoice, null);
  // 备机预备时拿到的是当前进度（含已生效分支）。
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  assert.equal(prepare.branch, 'kelp-forest');
  assert.equal(prepare.positionMs, 200);
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  const release = h.poll('reef-panel');
  h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', { mode: 'idle', commandId: release.id });
  const resume = h.poll('reef-spare');
  assert.equal(resume.action, 'resume');
  assert.equal(resume.branch, 'kelp-forest');
  assert.equal(resume.positionMs, 200);
});

test('a branch accepted while preparing is visible as pending and survives the handover window', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.frame('reef-panel', { mode: 'running', commandId: session.startedBy, positionMs: 50 });
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  // 预热期间互动不封停：仍可接收新的选择。
  h.edge.choose(supervisor, session.id, h.nextKey(), { branch: 'ray-meet' });
  const branch = h.poll('reef-panel');
  assert.equal(branch.action, 'branch');
  const waiting = h.edge.session(observer, session.id);
  assert.equal(waiting.pendingChoice.branch, 'ray-meet');
  assert.equal(waiting.handover.phase, 'preparing');
  // 输出权切换窗口关闭新的选择。
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  assert.throws(() => h.edge.choose(supervisor, session.id, h.nextKey(), { branch: 'other' }),
    code('handover_switching'));
  // 尚未证明选择生效时，值班员在等待视图里看到待确认选项与最后可确认位置。
  const release = h.poll('reef-panel');
  advanceKeepingFresh(h, 5_001);
  h.edge.tick();
  advanceKeepingFresh(h, 2_501);
  const blocked = h.edge.session(observer, session.id).handover;
  assert.equal(blocked.phase, 'awaiting_release');
  assert.equal(blocked.pendingChoice.branch, 'ray-meet');
  assert.equal(blocked.lastConfirmed.positionMs, 50);
});

test('door opening during a handover still stops the session through the original stop conditions', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  const release = h.poll('reef-panel');
  h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', { mode: 'idle', commandId: release.id });
  const resume = h.poll('reef-spare');
  assert.equal(resume.action, 'resume');
  // 接续指令在途时门磁打开：停场必须服从原场条件，指令发给即将输出的备机。
  h.frame('reef-door', { closed: false });
  const stopping = h.edge.session(observer, session.id);
  assert.equal(stopping.phase, 'stopping');
  assert.equal(stopping.stop.reason, 'guard_open');
  const stop = h.poll('reef-spare');
  assert.equal(stop.action, 'stop');
  h.frame('reef-spare', { commandId: stop.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-spare', { mode: 'idle', commandId: stop.id });
  const ended = h.edge.session(observer, session.id);
  assert.equal(ended.outcome, 'stopped');
  // 一场只核算一次：交班记录里仍只有这一场的观众和时长。
  h.advance(1);
  const report = h.edge.handoff(observer, { from: session.requestedAt - 1, to: h.now, zone: 'reef' });
  assert.equal(report.totals.requested, 1);
  assert.equal(report.totals.completedGuests, session.guests);
});

test('aborting during preparation returns the session to ordinary single-controller operation', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  const aborted = h.edge.cancelHandover(supervisor, session.id, h.nextKey(), staffAction).value;
  assert.equal(aborted.phase, 'aborted');
  assert.equal(h.edge.session(observer, session.id).output.deviceId, 'reef-panel');
  // 备机迟到的预备回执不再影响场次。
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  assert.equal(h.edge.session(observer, session.id).handover.phase, 'aborted');
  assert.equal(h.poll('reef-panel'), null);
});

test('a rejected preparation aborts automatically and the spare can be retried after recovery', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', {
    commandId: prepare.id, result: 'rejected', reason: '节目库不可读',
  }, { kind: 'ack' });
  const view = h.edge.session(observer, session.id).handover;
  assert.equal(view.phase, 'aborted');
  assert.equal(view.abortReason, 'prepare_rejected');
  // 主机输出未受影响。
  assert.equal(h.edge.session(observer, session.id).output.deviceId, 'reef-panel');
  h.frame('reef-spare', { mode: 'idle', commandId: null });
  const retry = h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' }).value;
  assert.equal(retry.phase, 'preparing');
});

test('the scheduled end time still stops the session during a handover without a second session', t => {
  const h = rig(t);
  const { session } = runningDual(h);
  h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' });
  const prepare = h.poll('reef-spare');
  h.frame('reef-spare', { commandId: prepare.id, result: 'applied' }, { kind: 'ack' });
  h.edge.commitHandover(supervisor, session.id, h.nextKey());
  const release = h.poll('reef-panel');
  h.frame('reef-panel', { commandId: release.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-panel', { mode: 'paused', commandId: release.id, positionMs: 100 });
  const resume = h.poll('reef-spare');
  assert.equal(resume.action, 'resume');
  // 推进到原定结束时刻，环境传感器保持新鲜以排除其他停场原因。
  advanceKeepingFresh(h, session.runDueAt - h.now);
  h.edge.tick();
  const stopping = h.edge.session(observer, session.id);
  assert.equal(stopping.phase, 'stopping');
  assert.equal(stopping.stop.reason, 'scheduled_end');
  // 停机指令发给即将输出的备机。
  const stop = h.poll('reef-spare');
  assert.equal(stop.action, 'stop');
  h.frame('reef-spare', { commandId: stop.id, result: 'applied' }, { kind: 'ack' });
  h.frame('reef-spare', { mode: 'idle', commandId: stop.id });
  const ended = h.edge.session(observer, session.id);
  assert.equal(ended.outcome, 'stopped');
  assert.equal(ended.runDueAt, session.runDueAt);
  h.advance(1);
  const report = h.edge.handoff(observer, { from: session.requestedAt - 1, to: h.now, zone: 'reef' });
  assert.equal(report.totals.requested, 1);
});

test('zones without a paired standby keep the original single-controller workflow', t => {
  const h = rig(t);
  // 只配对主机和环境传感器，备机保持未配对。
  h.pair('reef-panel');
  h.pair('reef-count');
  h.pair('reef-door');
  h.frame('reef-panel', { mode: 'idle', commandId: null });
  h.frame('reef-count', { count: 2 });
  h.frame('reef-door', { closed: true });
  const zone = h.edge.zone(observer, 'reef');
  assert.equal(zone.canOpen, true);
  assert.deepEqual(zone.notices, ['controller_reef-spare_unpaired']);
  const started = h.begin('reef', 2, 60_000);
  const startCmd = h.poll('reef-panel');
  h.ack(startCmd);
  h.frame('reef-panel', { mode: 'running', commandId: startCmd.id, positionMs: 0 });
  const session = h.edge.session(observer, started.id);
  assert.equal(session.phase, 'running');
  assert.equal(session.handover, null);
  // 没有备机时发起交接被明确拒绝。
  assert.throws(
    () => h.edge.handover(supervisor, session.id, h.nextKey(), { target: 'reef-spare' }),
    code('spare_not_ready'),
  );
});
