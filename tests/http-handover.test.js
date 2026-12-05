import test from 'node:test';
import assert from 'node:assert/strict';
import { httpRig, observer, rig, supervisor, staffAction } from './site-support.js';

test('handover routes enforce supervisor role, idempotency and validation over HTTP', async t => {
  const h = rig(t);
  h.fresh();
  const s = h.begin('reef', 2, 60_000);
  const start = h.poll('reef-panel');
  h.ack(start);
  h.frame('reef-panel', { mode: 'running', commandId: start.id, positionMs: 0 });
  const { call } = await httpRig(t, h);
  // 值班员和观察员不能发起交接。
  assert.equal((await call(`/v1/sessions/${s.id}/handover`, {
    actor: 'observer', key: 'x', body: { target: 'reef-spare' },
  })).status, 403);
  // 主管成功发起。
  const ok = await call(`/v1/sessions/${s.id}/handover`, {
    actor: 'supervisor', key: 'ho-1', body: { target: 'reef-spare', reason: '演练' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.value.phase, 'preparing');
  // 同一幂等键重放返回同一结果。
  const replay = await call(`/v1/sessions/${s.id}/handover`, {
    actor: 'supervisor', key: 'ho-1', body: { target: 'reef-spare', reason: '演练' },
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data.value, ok.data.value); assert.equal(replay.data.replay, true);
  // 同键不同内容被拒。
  const conflict = await call(`/v1/sessions/${s.id}/handover`, {
    actor: 'supervisor', key: 'ho-1', body: { target: 'reef-spare', reason: '不同内容' },
  });
  assert.equal(conflict.data.error.code, 'identity_conflict');
  // 未知设备。
  const bad = await call(`/v1/sessions/${s.id}/handover`, {
    actor: 'supervisor', key: 'ho-2', body: { target: 'nope' },
  });
  assert.equal(bad.data.error.code, 'handover_active');
  // 分支选择缺少字段。
  const badChoice = await call(`/v1/sessions/${s.id}/choices`, {
    actor: 'supervisor', key: 'c-1', body: {},
  });
  assert.equal(badChoice.status, 400);
});
