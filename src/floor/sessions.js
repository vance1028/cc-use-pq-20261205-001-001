import { absent, conflict } from '../wire/values.js';
import { zoneSignals } from './devices.js';
import { admissionReasons, operationReasons } from './interlocks.js';
import { hold } from './incidents.js';
import {
  commandView, confirmsPhysicalState, createCommand, expireCommand, loadCommand,
} from '../control/outbox.js';
import {
  abortHandover, activeHandover, applyConfirmedProgress, handoverView, reconcileTransfer,
} from './transfer.js';

export function loadFloor(tx, zone) {
  return tx.get('zone', zone.id) ?? {
    current: null,
    lastSession: null,
    commandCounter: 0,
    maintenance: null,
    incident: null,
  };
}

export function saveFloor(tx, zone, state) {
  tx.put('zone', zone.id, state);
}

export function getSession(tx, id) {
  const session = tx.get('session', id);
  if (!session) {
    absent('session', id);
  }
  return session;
}

export function sessionView(tx, session, zone, now) {
  return {
    ...session,
    command: commandView(loadCommand(tx, session)),
    handover: session.handover ? handoverView(tx, session, zone, now) : null,
  };
}

function saveSession(tx, session) {
  tx.put('session', session.id, session);
}

function transition(tx, session, phase, now, details) {
  session.phase = phase;
  session.changedAt = now;
  saveSession(tx, session);
  tx.record(`session_${phase}`, now, {
    zone: session.zone, session: session.id, commandId: session.commandId, ...details,
  });
}

export function start(tx, zone, state, input, actor, now) {
  if (input.guests > zone.capacity || input.durationMs > zone.maxRunMs) {
    conflict('session_limits', 'The requested group or duration exceeds this zone limits', {
      maxGuests: zone.capacity, maxRunMs: zone.maxRunMs,
    });
  }
  const signals = zoneSignals(tx, zone, now);
  const reasons = admissionReasons(state, signals, zone, input.guests);
  if (reasons.length) {
    conflict('admission_blocked', 'The zone is not ready for this group', { reasons });
  }
  const id = tx.allocate('session');
  tx.record('session_requested', now, {
    zone: zone.id, session: id, actor, program: input.program, guests: input.guests, durationMs: input.durationMs,
    supportingSamples: Object.fromEntries([
      ...Object.entries(signals).filter(([role]) => role !== 'controllers' && role !== 'controller')
        .map(([role, signal]) => [role, { generation: signal.generation, seq: signal.sample?.seq ?? null }]),
      ...signals.controllers.map(signal => [
        `controller:${signal.id}`, { generation: signal.generation, seq: signal.sample?.seq ?? null },
      ]),
    ]),
  });
  const output = signals.controller;
  const session = {
    id, zone: zone.id, ...input, actor,
    requestedAt: now, changedAt: now, startedAt: null, endedAt: null, runDueAt: null,
    commandId: null, startedBy: null, playCommandId: null, outcome: null, stop: null,
    controllerGeneration: output.generation,
    output: { deviceId: output.id, generation: output.generation, grantedAt: now },
    progress: { positionMs: 0, branch: null, observedAt: null, branchConfirmedAt: null },
    pendingChoice: null,
    handover: null,
  };
  const command = createCommand(tx, zone, session, 'start', output, state, now);
  session.commandId = command.id;
  state.current = id;
  transition(tx, session, 'starting', now, { actor });
  return sessionView(tx, session, zone, now);
}

function finish(tx, zone, state, session, command, now, outcome, reason) {
  expireCommand(tx, command, now, reason);
  if (activeHandover(session)) {
    abortHandover(tx, zone, session, now, 'session_ended');
  }
  session.endedAt = now;
  session.outcome = outcome;
  state.current = null;
  state.lastSession = session.id;
  const certifiedRunMs = outcome === 'stopped' ? Math.max(0, Math.min(
    now, session.runDueAt, session.stop.requestedAt,
  ) - session.startedAt) : 0;
  transition(tx, session, 'ended', now, {
    outcome, reason, startedAt: session.startedAt, guests: session.guests, certifiedRunMs,
  });
}

function stopTarget(signals, session, handover = activeHandover(session)) {
  // 接续（resuming）阶段备机即将或已经持有输出权，停机指令必须发给备机；
  // 其余阶段发给当前输出机。
  if (handover && ['resuming', 'blocked'].includes(handover.phase) &&
    handover.target !== session.output.deviceId) {
    return signals.controllers.find(signal => signal.id === handover.target);
  }
  return signals.controllers.find(signal => signal.id === session.output.deviceId) ?? signals.controller;
}

function requireStop(tx, zone, state, session, signals, now, reason, actor = null) {
  const previous = loadCommand(tx, session);
  const handover = activeHandover(session);
  // 先确定停机目标，再终结交接：resuming 阶段即使交接随后被标记 blocked/aborted，
  // 停机指令仍要送到即将输出的备机，而不是已经让出的旧机。
  const target = stopTarget(signals, session, handover);
  if (handover && handover.phase !== 'resuming') {
    abortHandover(tx, zone, session, now, 'stop_requested', actor);
    if (session.phase === 'running') {
      session.commandId = session.playCommandId;
      saveSession(tx, session);
    }
  }
  session.stop = { reason, actor, requestedAt: now, priorExpiry: previous.expiresAt };
  if (session.phase === 'starting' && previous.firstDeliveredAt === null) {
    finish(tx, zone, state, session, previous, now, 'cancelled_before_delivery', reason);
    return;
  }
  expireCommand(tx, previous, now, reason);
  if (handover?.phase === 'resuming') {
    handover.phase = 'blocked';
    handover.changedAt = now;
    handover.abortReason = 'stop_requested';
    saveSession(tx, session);
  } else if (target.generation !== session.controllerGeneration) {
    hold(tx, zone, state, now, 'controller_binding_changed', previous);
    finish(tx, zone, state, session, previous, now, 'unconfirmed', 'controller_binding_changed');
    return;
  }
  const command = createCommand(tx, zone, session, 'stop', target, state, now);
  session.commandId = command.id;
  transition(tx, session, 'stopping', now, { reason, actor, target: target.id });
}

export function requestStop(tx, zone, state, session, now, note, actor) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer has control of the zone');
  }
  if (session.phase === 'stopping') {
    conflict('already_stopping', 'The zone is already waiting for a stop');
  }
  requireStop(tx, zone, state, session, zoneSignals(tx, zone, now, session.output.deviceId),
    now, note.reason, actor);
  return sessionView(tx, session, zone, now);
}

function settleStop(tx, zone, state, session, command, signals, now) {
  const target = signals.controllers.find(signal => signal.id === command.device) ?? signals.controller;
  if (confirmsPhysicalState(command, target) && now < command.expiresAt) {
    const outcome = session.startedAt === null ? 'start_interrupted' : 'stopped';
    finish(tx, zone, state, session, command, now, outcome, 'idle_confirmed');
    return;
  }
  let reason = null;
  if (target.generation !== command.generation) {
    reason = 'controller_binding_changed';
  } else if (command.status === 'rejected') {
    reason = 'stop_rejected';
  } else if (now >= command.expiresAt) {
    reason = 'stop_confirmation_timeout';
  }
  if (reason) {
    hold(tx, zone, state, now, reason, { ...command, expiresAt: Math.max(command.expiresAt, session.stop.priorExpiry) });
    finish(tx, zone, state, session, command, now, 'unconfirmed', reason);
  }
}

function checkIdle(tx, zone, state, signals, now) {
  for (const signal of signals.controllers) {
    if (signal.status === 'fresh' && (signal.sample.mode === 'running' || signal.sample.mode === 'paused')) {
      hold(tx, zone, state, now, 'uncommanded_run');
      return;
    }
  }
}

function stopReason(session, command, signals, state, zone, now) {
  if (state.maintenance) {
    return 'maintenance_enabled';
  }
  const reasons = operationReasons(session, signals, zone);
  if (reasons.length) {
    return reasons[0];
  }
  if (session.phase === 'starting') {
    if (command.status === 'rejected') {
      return 'start_rejected';
    }
    if (now >= command.expiresAt) {
      return 'start_confirmation_timeout';
    }
  } else if (now >= session.runDueAt) {
    return 'scheduled_end';
  }
  return null;
}

// 交接窗口内仍然生效的现场安全条件：门磁、人数、维护和原定结束时刻。
// 控制器自身的模式/绑定判定交给交接状态机，避免旧机让出被误判为场次故障。
function environmentalStopReason(session, signals, state, zone, now) {
  if (state.maintenance) {
    return 'maintenance_enabled';
  }
  if (signals.guard.status === 'fresh' && !signals.guard.sample.closed) {
    return 'guard_open';
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count !== session.guests) {
    return 'guest_count_changed';
  }
  if (signals.guard.status !== 'fresh') {
    return `guard_${signals.guard.status}`;
  }
  if (signals.occupancy.status !== 'fresh') {
    return `occupancy_${signals.occupancy.status}`;
  }
  if (now >= session.runDueAt) {
    return 'scheduled_end';
  }
  return null;
}

export function reconcile(tx, zone, state, now) {
  const outputId = state.current ? getSession(tx, state.current).output?.deviceId ?? null : null;
  const signals = zoneSignals(tx, zone, now, outputId);
  if (!state.current) {
    checkIdle(tx, zone, state, signals, now);
    return;
  }
  const session = getSession(tx, state.current);
  if (session.phase === 'stopping') {
    settleStop(tx, zone, state, session, loadCommand(tx, session), signals, now);
    return;
  }
  reconcileTransfer(tx, zone, state, session, now);
  if (session.phase === 'stopping') {
    settleStop(tx, zone, state, session, loadCommand(tx, session),
      zoneSignals(tx, zone, now, session.output.deviceId), now);
    return;
  }
  if (session.phase === 'ended') {
    return;
  }
  const liveSignals = zoneSignals(tx, zone, now, session.output.deviceId);
  // 交接已进入接续或等待让出阶段：控制器输出权核对交给交接状态机，
  // 但门磁、人数、维护和计划结束等现场安全条件仍然必须触发停场。
  const handover = activeHandover(session);
  if (handover && ['resuming', 'releasing', 'awaiting_release', 'blocked'].includes(handover.phase)) {
    const environmental = environmentalStopReason(session, liveSignals, state, zone, now);
    if (environmental) {
      requireStop(tx, zone, state, session, liveSignals, now, environmental);
    }
    return;
  }
  applyConfirmedProgress(tx, zone, session, liveSignals, now);
  // 交接完成后，退役控制器若仍上报运行/暂停，属于失控输出：登记安全留置，
  // 但输出权保留在当前输出机上，旧机不能重新掌握该场。
  const completedHandover = session.handover?.phase === 'completed' ? session.handover : null;
  if (completedHandover) {
    const retired = liveSignals.controllers.find(signal => signal.id === completedHandover.source);
    if (retired?.status === 'fresh' &&
      ['running', 'paused'].includes(retired.sample.mode) && !state.incident) {
      hold(tx, zone, state, now, 'retired_controller_output', null, session.id);
    }
  }
  const reason = stopReason(session, loadCommand(tx, session), liveSignals, state, zone, now);
  if (reason) {
    requireStop(tx, zone, state, session, liveSignals, now, reason);
    if (!state.current) {
      checkIdle(tx, zone, state, liveSignals, now);
    }
    return;
  }
  const current = loadCommand(tx, session);
  if (session.phase === 'starting' && confirmsPhysicalState(current, liveSignals.controller)) {
    session.startedAt = now;
    session.runDueAt = Math.min(now, current.acknowledgement.observedAt) + session.durationMs;
    session.startedBy = current.id;
    session.playCommandId = current.id;
    expireCommand(tx, current, now, 'running_confirmed');
    transition(tx, session, 'running', now, { dueAt: session.runDueAt });
    if (now >= session.runDueAt) {
      requireStop(tx, zone, state, session, liveSignals, now, 'scheduled_end');
    }
  }
}
