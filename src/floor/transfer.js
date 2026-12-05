import { conflict } from '../wire/values.js';
import { zoneSignals } from './devices.js';
import { hold } from './incidents.js';
import {
  commandView, createCommand, expireCommand, loadCommand,
} from '../control/outbox.js';

export function controllerSlot(zone, deviceId) {
  return zone.devices.findIndex(device => device.role === 'controller' && device.id === deviceId);
}

function save(tx, session) {
  tx.put('session', session.id, session);
}

export function activeHandover(session) {
  return session.handover && session.handover.phase !== 'completed' &&
    session.handover.phase !== 'aborted' ? session.handover : null;
}

function requireNoHandover(session) {
  if (activeHandover(session)) {
    conflict('handover_active', 'This session already has a controller handover in progress', {
      phase: session.handover.phase,
    });
  }
}

function findController(signals, deviceId) {
  return signals.controllers.find(signal => signal.id === deviceId) ?? null;
}

// 备机预备：主管在不触碰主机输出权的前提下，让备用控制器装载节目和已确认进度。
export function beginHandover(tx, zone, state, session, input, actor, now) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer controls the zone');
  }
  if (session.phase !== 'running') {
    conflict('handover_unsupported_phase',
      'Controller handover is only available once playback is confirmed running', { phase: session.phase });
  }
  requireNoHandover(session);
  if (controllerSlot(zone, input.target) === -1) {
    conflict('unknown_controller', 'The target is not a controller of this zone', { target: input.target });
  }
  if (input.target === session.output.deviceId) {
    conflict('target_is_output', 'The active output controller cannot prepare against itself');
  }
  const signals = zoneSignals(tx, zone, now);
  const spare = findController(signals, input.target);
  const reasons = [];
  if (spare.status === 'unpaired') {
    reasons.push('spare_unpaired');
  } else if (spare.status !== 'fresh') {
    reasons.push(`spare_${spare.status}`);
  } else if (spare.sample.mode === 'fault') {
    reasons.push('spare_fault');
  } else if (spare.sample.mode !== 'idle') {
    reasons.push('spare_not_idle');
  }
  if (reasons.length) {
    conflict('spare_not_ready', 'The standby controller cannot take preparation yet', { reasons });
  }
  const id = tx.allocate('handover');
  const prepare = createCommand(tx, zone, session, 'prepare', spare, state, now, {
    positionMs: session.progress.positionMs,
    branch: session.progress.branch,
    snapshot: {
      program: session.program,
      guests: session.guests,
      startedAt: session.startedAt,
      runDueAt: session.runDueAt,
      pendingChoice: session.pendingChoice ? {
        branch: session.pendingChoice.branch, commandId: session.pendingChoice.commandId,
      } : null,
    },
  });
  session.handover = {
    id,
    phase: 'preparing',
    reason: input.reason,
    actor,
    requestedAt: now,
    changedAt: now,
    source: session.output.deviceId,
    target: input.target,
    prepareCommandId: prepare.id,
    releaseCommandId: null,
    resumeCommandId: null,
    releaseBasis: null,
    overrideAt: null,
    completedAt: null,
    abortedAt: null,
    abortReason: null,
  };
  save(tx, session);
  tx.record('controller_handover_requested', now, {
    zone: zone.id, session: session.id, handover: id,
    actor, reason: input.reason, source: session.output.deviceId, target: input.target,
    commandId: prepare.id,
  });
  return handoverView(tx, session, zone, now);
}

function buildResume(tx, zone, state, session, signals, now, basis) {
  const spare = findController(signals, session.handover.target);
  const remainingMs = Math.max(0, session.runDueAt - now);
  const resume = createCommand(tx, zone, session, 'resume', spare, state, now, {
    positionMs: session.progress.positionMs,
    branch: session.progress.branch,
    remainingMs,
  });
  session.handover.phase = 'resuming';
  session.handover.changedAt = now;
  session.handover.resumeCommandId = resume.id;
  session.handover.releaseBasis = basis;
  session.commandId = resume.id;
  save(tx, session);
  tx.record('controller_handover_resuming', now, {
    zone: zone.id, session: session.id, handover: session.handover.id,
    source: session.handover.source, target: session.handover.target,
    commandId: resume.id, basis, positionMs: session.progress.positionMs,
    branch: session.progress.branch, remainingMs,
  });
}

function freshRunning(signal, now, zone) {
  return signal.status === 'fresh' && signal.sample?.mode === 'running' &&
    now - signal.sample.at < zone.freshMs;
}

// 输出权交接的让出让定：只有旧机明确确认、旧绑定被配对换代，或超时围栏+主管强制，
// 才能把输出权交给备机。迟到的旧机回报永远无法推翻这里的结论。
export function reconcileTransfer(tx, zone, state, session, now) {
  const handover = activeHandover(session);
  if (!handover || session.phase === 'ended') {
    return;
  }
  const signals = zoneSignals(tx, zone, now, session.output.deviceId);
  const source = findController(signals, handover.source);
  const spare = findController(signals, handover.target);

  if (handover.phase === 'preparing') {
    const prepare = tx.get('command', handover.prepareCommandId);
    if (prepare.status === 'rejected') {
      abortHandover(tx, zone, session, now, 'prepare_rejected');
      return;
    }
    if (now >= prepare.expiresAt && prepare.acknowledgement === null) {
      expireCommand(tx, prepare, now, 'preparation_timeout');
      abortHandover(tx, zone, session, now, 'preparation_timeout');
      return;
    }
    return;
  }

  if (handover.phase === 'releasing') {
    const release = tx.get('command', handover.releaseCommandId);
    const sourceRebound = source.generation !== release.generation;
    // 明确让出证据：release 已应用，且旧机在交付后报出与该指令绑定的
    // 暂停（画面冻结）或空闲样本。两者都证明输出权已经交出。
    const releasedModes = ['idle', 'paused'];
    const releaseEvidence = release.status === 'applied' && source.status === 'fresh' &&
      releasedModes.includes(source.sample.mode) &&
      source.sample.commandId === release.id &&
      source.sample.observedAt >= release.firstDeliveredAt;
    if (releaseEvidence) {
      const basis = source.sample.mode === 'paused' ? 'paused_confirmed' : 'idle_confirmed';
      expireCommand(tx, release, now, 'release_confirmed');
      tx.record('controller_release_confirmed', now, {
        zone: zone.id, session: session.id, handover: handover.id,
        device: source.id, commandId: release.id, basis,
      });
      buildResume(tx, zone, state, session, signals, now, basis);
      return;
    }
    if (sourceRebound) {
      expireCommand(tx, release, now, 'binding_replaced');
      tx.record('controller_release_confirmed', now, {
        zone: zone.id, session: session.id, handover: handover.id,
        device: source.id, commandId: release.id, basis: 'binding_replaced',
      });
      buildResume(tx, zone, state, session, signals, now, 'binding_replaced');
      return;
    }
    if (release.status === 'rejected') {
      expireCommand(tx, release, now, 'release_rejected');
      handover.phase = 'blocked';
      handover.changedAt = now;
      save(tx, session);
      hold(tx, zone, state, now, 'release_rejected', release, session.id);
      tx.record('controller_handover_blocked', now, {
        zone: zone.id, session: session.id, handover: handover.id, reason: 'release_rejected',
      });
      return;
    }
    if (now >= release.expiresAt) {
      const mayStillOutput = freshRunning(source, now, zone);
      handover.phase = 'awaiting_release';
      handover.changedAt = now;
      save(tx, session);
      tx.record('controller_handover_waiting', now, {
        zone: zone.id, session: session.id, handover: handover.id,
        device: source.id, mayStillOutput, commandId: release.id,
        fenceUntil: release.expiresAt + zone.freshMs,
      });
      if (!state.incident) {
        hold(tx, zone, state, now, 'output_release_unconfirmed', {
          ...release, expiresAt: release.expiresAt + zone.freshMs,
        }, session.id);
      }
    }
    return;
  }

  if (handover.phase === 'awaiting_release') {
    // 等待状态下的“哪台尚可能输出”由视图依据最新样本实时给出，
    // 不再为每次对账产生事件，避免网关重启后的事件洪水。
    return;
  }

  if (handover.phase === 'resuming') {
    const resume = tx.get('command', handover.resumeCommandId);
    if (resume.status === 'applied' && spare.status === 'fresh' &&
      spare.sample.mode === 'running' && spare.sample.commandId === resume.id &&
      spare.sample.observedAt >= resume.firstDeliveredAt) {
      expireCommand(tx, resume, now, 'resume_confirmed');
      session.output = { deviceId: spare.id, generation: spare.generation, grantedAt: now };
      session.controllerGeneration = spare.generation;
      session.startedBy = resume.id;
      // 接续指令确认后即成为当前播放指令，常规运行联锁以它核对运行状态。
      session.playCommandId = resume.id;
      handover.phase = 'completed';
      handover.changedAt = now;
      handover.completedAt = now;
      save(tx, session);
      tx.record('controller_handover_completed', now, {
        zone: zone.id, session: session.id, handover: handover.id,
        device: spare.id, commandId: resume.id,
      });
      return;
    }
    if (resume.status === 'rejected' || (now >= resume.expiresAt && resume.acknowledgement === null)) {
      const reason = resume.status === 'rejected' ? 'resume_rejected' : 'resume_confirmation_timeout';
      if (resume.acknowledgement === null) {
        expireCommand(tx, resume, now, reason);
      }
      handover.phase = 'blocked';
      handover.changedAt = now;
      save(tx, session);
      hold(tx, zone, state, now, reason, resume, session.id);
      tx.record('controller_handover_blocked', now, {
        zone: zone.id, session: session.id, handover: handover.id, reason,
      });
    }
  }
}

export function commitHandover(tx, zone, state, session, now) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer controls the zone');
  }
  const handover = activeHandover(session);
  if (!handover) {
    conflict('no_handover', 'Start a controller handover before committing it');
  }
  if (handover.phase !== 'preparing') {
    conflict('handover_not_preparing', 'The handover can only be committed from the preparing phase', {
      phase: handover.phase,
    });
  }
  const prepare = tx.get('command', handover.prepareCommandId);
  if (prepare.status !== 'applied') {
    conflict('spare_not_prepared', 'Wait until the standby controller confirms preparation', {
      commandStatus: prepare.status,
    });
  }
  const signals = zoneSignals(tx, zone, now, session.output.deviceId);
  const source = findController(signals, handover.source);
  // 尚未证明生效的分支选择必须保留：等待视图会把它连同最后可确认位置一起
  // 交给值班员，由现场判断后在备机接续时选择对应段落，不能在换机时静默丢弃。
  const previous = loadCommand(tx, session);
  if (previous && previous.resolvedAt === null && previous.id !== prepare.id &&
    !(session.pendingChoice && previous.id === session.pendingChoice.commandId)) {
    expireCommand(tx, previous, now, 'output_release_requested');
  }
  const release = createCommand(tx, zone, session, 'release', source, state, now, {
    positionMs: session.progress.positionMs,
    branch: session.progress.branch,
  });
  handover.phase = 'releasing';
  handover.changedAt = now;
  handover.releaseCommandId = release.id;
  session.commandId = release.id;
  save(tx, session);
  tx.record('controller_handover_committed', now, {
    zone: zone.id, session: session.id, handover: handover.id,
    commandId: release.id, source: source.id, target: handover.target,
  });
  reconcileTransfer(tx, zone, state, session, now);
  return handoverView(tx, session, zone, now);
}

// 等待结果不明时的处置：release 指令已超时、且围栏期内没有任何来自旧绑定的新运行证据，
// 主管登记依据后强制接续；安全留置同步记录旧机仍可能输出的不确定性。
export function overrideHandover(tx, zone, state, session, note, actor, now) {
  const handover = activeHandover(session);
  if (!handover || handover.phase !== 'awaiting_release') {
    conflict('override_unavailable', 'Forced takeover is only offered while release is unconfirmed');
  }
  const release = tx.get('command', handover.releaseCommandId);
  const signals = zoneSignals(tx, zone, now, session.output.deviceId);
  const source = findController(signals, handover.source);
  const fenceUntil = release.expiresAt + zone.freshMs;
  if (now < fenceUntil) {
    conflict('release_fence_active', 'Wait for the delivery fence before forcing the takeover', {
      fenceUntil, mayStillOutput: freshRunning(source, now, zone),
    });
  }
  if (freshRunning(source, now, zone)) {
    conflict('old_player_may_output', 'Fresh running evidence still arrives from the old controller', {
      device: source.id, observedAt: source.sample.at,
    });
  }
  handover.overrideAt = now;
  save(tx, session);
  tx.record('controller_handover_overridden', now, {
    zone: zone.id, session: session.id, handover: handover.id,
    actor, reason: note.reason, fenceUntil,
  });
  buildResume(tx, zone, state, session, signals, now, 'supervisor_override');
  return handoverView(tx, session, zone, now);
}

export function abortHandover(tx, zone, session, now, reason, actor = null) {
  const handover = activeHandover(session);
  if (!handover) {
    conflict('no_handover', 'There is no active handover to cancel');
  }
  const staffCancellation = actor !== null;
  // 系统内部（停场/场次结束）可以终结任何阶段的交接；值班员只能在尚未实质切换时取消。
  const abortable = staffCancellation
    ? ['preparing', 'awaiting_release', 'releasing']
    : ['preparing', 'awaiting_release', 'releasing', 'resuming', 'blocked'];
  if (!abortable.includes(handover.phase)) {
    conflict('handover_not_abortable', 'This handover phase cannot be cancelled', { phase: handover.phase });
  }
  for (const commandId of [handover.prepareCommandId, handover.releaseCommandId, handover.resumeCommandId]) {
    if (commandId) {
      const command = tx.get('command', commandId);
      if (command && command.resolvedAt === null) {
        expireCommand(tx, command, now, reason);
      }
    }
  }
  handover.phase = 'aborted';
  handover.changedAt = now;
  handover.abortedAt = now;
  handover.abortReason = reason;
  save(tx, session);
  tx.record('controller_handover_aborted', now, {
    zone: zone.id, session: session.id, handover: handover.id, reason, actor,
  });
  return handoverView(tx, session, zone, now);
}

// 观众现场选择：面向当前持有输出权的控制器发 branch 指令；交接预备期间互动不封停。
export function requestChoice(tx, zone, state, session, input, actor, now) {
  if (state.current !== session.id || session.phase === 'ended') {
    conflict('session_inactive', 'This session no longer controls the zone');
  }
  if (session.phase === 'stopping') {
    conflict('choice_while_stopping', 'The session is ending; new branch choices are closed');
  }
  const handover = activeHandover(session);
  if (handover && !['preparing'].includes(handover.phase)) {
    conflict('handover_switching', 'Wait for the output switch before sending another branch choice', {
      phase: handover.phase,
    });
  }
  if (session.pendingChoice) {
    conflict('choice_pending', 'The previous branch choice is still awaiting confirmation', {
      branch: session.pendingChoice.branch,
    });
  }
  const signals = zoneSignals(tx, zone, now, session.output.deviceId);
  const output = findController(signals, session.output.deviceId);
  const command = createCommand(tx, zone, session, 'branch', output, state, now, {
    branch: input.branch,
    positionMs: session.progress.positionMs,
  });
  session.pendingChoice = {
    branch: input.branch,
    commandId: command.id,
    requestedAt: now,
    requestedBy: actor,
    reason: input.reason,
    confirmedAt: null,
  };
  session.commandId = command.id;
  save(tx, session);
  tx.record('branch_choice_requested', now, {
    zone: zone.id, session: session.id, commandId: command.id,
    actor, branch: input.branch, reason: input.reason,
  });
  return handoverView(tx, session, zone, now);
}

// 把设备实测状态归约为已确认进度和已生效分支；所有依据都是持久化样本与指令，
// 网关重启后可重新得出同一结论。
export function applyConfirmedProgress(tx, zone, session, signals, now) {
  if (!['running', 'resuming'].includes(session.phase)) {
    return;
  }
  const output = findController(signals, session.output.deviceId);
  if (!output || output.status !== 'fresh' || output.sample.mode !== 'running') {
    return;
  }
  if (session.handover?.phase === 'resuming') {
    return;
  }
  const sample = output.sample;
  if (Number.isSafeInteger(sample.positionMs) && sample.positionMs >= session.progress.positionMs) {
    const advanced = sample.positionMs !== session.progress.positionMs;
    session.progress.positionMs = sample.positionMs;
    session.progress.observedAt = sample.at;
    if (advanced) {
      save(tx, session);
      tx.record('playback_progress_confirmed', now, {
        zone: zone.id, session: session.id, device: output.id,
        positionMs: sample.positionMs, branch: session.progress.branch,
        observedAt: sample.observedAt,
      });
    }
  }
  if (session.pendingChoice && sample.branch === session.pendingChoice.branch &&
    sample.commandId === session.pendingChoice.commandId) {
    const choice = session.pendingChoice;
    choice.confirmedAt = now;
    session.progress.branch = choice.branch;
    session.progress.branchConfirmedAt = now;
    // branch 指令确认后即成为当前播放指令，后续运行状态以它为准。
    session.playCommandId = choice.commandId;
    session.pendingChoice = null;
    save(tx, session);
    tx.record('branch_choice_confirmed', now, {
      zone: zone.id, session: session.id, device: output.id,
      branch: choice.branch, commandId: choice.commandId, observedAt: sample.observedAt,
    });
  }
}

export function handoverView(tx, session, zone, now) {
  const handover = session.handover;
  if (!handover) {
    return null;
  }
  const view = { ...handover };
  view.prepareCommand = handover.prepareCommandId ?
    commandView(tx.get('command', handover.prepareCommandId)) : null;
  view.releaseCommand = handover.releaseCommandId ?
    commandView(tx.get('command', handover.releaseCommandId)) : null;
  view.resumeCommand = handover.resumeCommandId ?
    commandView(tx.get('command', handover.resumeCommandId)) : null;
  const signals = zoneSignals(tx, zone, now, session.output.deviceId);
  const source = signals.controllers.find(signal => signal.id === handover.source) ?? null;
  const target = signals.controllers.find(signal => signal.id === handover.target) ?? null;
  if (handover.phase === 'awaiting_release') {
    const release = tx.get('command', handover.releaseCommandId);
    const fenceUntil = release.expiresAt + zone.freshMs;
    view.fenceUntil = fenceUntil;
    view.sourceOutput = classifyOutput(source, release, now, zone);
    view.targetReadiness = target ? {
      device: target.id,
      status: target.status,
      mode: target.sample?.mode ?? null,
      mayResume: target.status === 'fresh' && target.sample?.mode === 'idle',
    } : null;
    view.lastConfirmed = {
      positionMs: session.progress.positionMs,
      branch: session.progress.branch,
      observedAt: session.progress.observedAt,
    };
    if (session.pendingChoice) {
      view.pendingChoice = {
        branch: session.pendingChoice.branch,
        commandId: session.pendingChoice.commandId,
        requestedAt: session.pendingChoice.requestedAt,
        confirmed: false,
      };
    }
  }
  if (session.pendingChoice) {
    view.pendingChoice = {
      branch: session.pendingChoice.branch,
      commandId: session.pendingChoice.commandId,
      requestedAt: session.pendingChoice.requestedAt,
      confirmed: false,
    };
  }
  const actionable = [];
  if (handover.phase === 'preparing') {
    actionable.push('commit_when_prepared', 'abort');
  } else if (handover.phase === 'releasing') {
    actionable.push('wait_release');
  } else if (handover.phase === 'awaiting_release') {
    actionable.push(now >= view.fenceUntil ? 'force_takeover' : 'wait_fence');
    actionable.push('abort');
  } else if (handover.phase === 'resuming') {
    actionable.push('wait_resume');
  } else if (handover.phase === 'blocked') {
    actionable.push('inspect_hold');
  }
  view.actionable = actionable;
  return view;
}

function classifyOutput(signal, release, now, zone) {
  if (!signal) {
    return { device: null, classification: 'unknown' };
  }
  const fresh = signal.status === 'fresh';
  const sample = signal.sample;
  const rebound = signal.generation !== release.generation;
  let classification;
  if (rebound) {
    classification = 'confirmed_stopped_binding_replaced';
  } else if (fresh && sample.mode === 'idle') {
    classification = 'confirmed_stopped';
  } else if (fresh && (sample.mode === 'running' || sample.mode === 'paused')) {
    classification = now - sample.at < zone.freshMs ? 'may_still_output' : 'stale_output_claim';
  } else if (signal.status === 'stale') {
    classification = 'silent_within_fence';
  } else {
    classification = signal.status;
  }
  return {
    device: signal.id,
    classification,
    generation: signal.generation,
    lastMode: sample?.mode ?? null,
    lastObservedAt: sample?.observedAt ?? null,
  };
}
