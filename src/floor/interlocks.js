import { zoneSignals } from './devices.js';
import { activeHandover } from './transfer.js';

function controllerLabel(signals, signal, suffix) {
  // 单控制器舱位保留历史原因名称，备用机未启用的舱位办理方式不变。
  return signals.controllers.length > 1
    ? `controller_${signal.id}_${suffix}`
    : `controller_${suffix}`;
}

export function signalReasons(signals, zone) {
  const problems = [];
  for (const [role, signal] of Object.entries(signals)) {
    if (role === 'controllers' || role === 'controller') {
      continue;
    }
    if (signal.status !== 'fresh') {
      problems.push(`${role}_${signal.status}`);
    }
  }
  const primary = signals.controllers[0];
  signals.controllers.forEach(signal => {
    if (signal.status !== 'fresh') {
      problems.push(controllerLabel(signals, signal, signal.status));
    }
  });
  if (signals.guard.status === 'fresh' && !signals.guard.sample.closed) {
    problems.push('guard_open');
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count > zone.capacity) {
    problems.push('over_capacity');
  }
  for (const signal of signals.controllers) {
    if (signal.status === 'fresh' && signal.sample.mode === 'fault') {
      problems.push(controllerLabel(signals, signal, 'fault'));
    }
  }
  return problems;
}

// 运行期安全判定只看当前持有输出权的控制器；备用槽位的静默不构成舱位故障。
export function operationSignalReasons(signals, zone, outputDeviceId, handover = null) {
  const problems = [];
  for (const [role, signal] of Object.entries(signals)) {
    if (role === 'controllers' || role === 'controller') {
      continue;
    }
    if (signal.status !== 'fresh') {
      problems.push(`${role}_${signal.status}`);
    }
  }
  const output = signals.controllers.find(signal => signal.id === outputDeviceId);
  if (output && output.status !== 'fresh') {
    // 交接释放阶段旧输出机换代后短暂无样本是 binding_replaced 的正常表现，
    // 状态机已据此推进，不再作为场次故障。
    const sourceRebound = handover && output.id === handover.source &&
      ['releasing', 'awaiting_release'].includes(handover.phase);
    if (!sourceRebound) {
      problems.push(controllerLabel(signals, output, output.status));
    }
  }
  if (signals.guard.status === 'fresh' && !signals.guard.sample.closed) {
    problems.push('guard_open');
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count > zone.capacity) {
    problems.push('over_capacity');
  }
  if (output?.status === 'fresh' && output.sample.mode === 'fault') {
    problems.push(controllerLabel(signals, output, 'fault'));
  }
  return problems;
}

export function admissionReasons(state, signals, zone, requestedGuests) {
  const primary = signals.controllers[0];
  const standbyUnpaired = new Set(signals.controllers
    .filter(signal => signal.id !== primary?.id && signal.status === 'unpaired')
    .map(signal => controllerLabel(signals, signal, 'unpaired')));
  const reasons = signalReasons(signals, zone).filter(reason => !standbyUnpaired.has(reason));
  if (state.maintenance) {
    reasons.push('maintenance');
  }
  if (state.incident) {
    reasons.push('safety_hold');
  }
  if (state.current) {
    reasons.push('session_active');
  }
  for (const signal of signals.controllers) {
    if (signal.status === 'fresh' && signal.sample.mode !== 'idle') {
      reasons.push(controllerLabel(signals, signal, 'not_idle'));
    }
  }
  if (signals.occupancy.status === 'fresh') {
    const { count } = signals.occupancy.sample;
    if (requestedGuests !== undefined && count !== requestedGuests) {
      reasons.push('guest_count_mismatch');
    }
    if (requestedGuests === undefined && count === 0) {
      reasons.push('no_guests_present');
    }
  }
  return reasons;
}

export function operationReasons(operation, signals, zone) {
  const handover = activeHandover(operation);
  const reasons = operationSignalReasons(signals, zone, operation.output?.deviceId, handover);
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count !== operation.guests) {
    reasons.push('guest_count_changed');
  }
  const output = signals.controllers.find(signal => signal.id === operation.output?.deviceId);
  if (handover) {
    // 交接窗口内旧机换代是预期的让出依据（binding_replaced），不是场次故障；
    // 输出权切换后由 handover 状态机负责核对新控制器，这里不再触发停场。
    if (handover.phase !== 'resuming' && output &&
      output.generation !== operation.output.generation &&
      !['releasing', 'awaiting_release'].includes(handover.phase)) {
      reasons.push('controller_binding_changed');
    }
    return reasons;
  }
  if (output && output.generation !== operation.controllerGeneration) {
    reasons.push('controller_binding_changed');
  }
  if (output?.status === 'fresh') {
    const { mode, commandId } = output.sample;
    if (handover) {
      // 交接释放窗口内源设备合法地处于 paused/idle；只有完全失控的 fault 才算异常。
      if (mode === 'fault') {
        reasons.push(controllerLabel(signals, output, 'fault'));
      }
      return reasons;
    }
    if (operation.phase === 'running') {
      if ((mode !== 'running' && mode !== 'paused') ||
        (mode === 'running' && commandId !== operation.playCommandId)) {
        reasons.push('unexpected_controller_state');
      }
    } else if (mode === 'running' && commandId !== operation.commandId) {
      reasons.push('foreign_run');
    }
  }
  return reasons;
}

export function clearReasons(state, signals, zone, now) {
  const reasons = [];
  for (const role of ['guard', 'occupancy']) {
    const signal = signals[role];
    if (signal.status !== 'fresh') {
      reasons.push(`${role}_${signal.status}`);
    }
  }
  if (state.current) {
    reasons.push('session_active');
  }
  const involved = involvedControllers(signals, state);
  for (const controller of involved) {
    if (controller.status !== 'fresh') {
      reasons.push(controllerLabel(signals, controller, controller.status));
      continue;
    }
    if (controller.sample.mode !== 'idle') {
      reasons.push(controllerLabel(signals, controller, 'not_idle'));
    }
    if (state.incident && controller.sample.at <= state.incident.openedAt) {
      reasons.push('idle_evidence_predates_hold');
    }
    if (state.incident?.fencedUntil > now) {
      reasons.push('previous_delivery_still_valid');
    } else if (state.incident && controller.sample.at < state.incident.fencedUntil) {
      reasons.push('idle_evidence_predates_fence');
    }
  }
  if (signals.occupancy.status === 'fresh' && signals.occupancy.sample.count !== 0 &&
    (state.incident || zone.requiresEmptyMaintenanceRelease)) {
    reasons.push('guests_present');
  }
  return reasons;
}

// 只有可能执行过留置所围栏指令的控制器才需要提交新的空闲证据；
// 从未参与该场输出的备机（无指令归属、静默）不能阻断现场恢复。
function involvedControllers(signals, state) {
  const incident = state.incident;
  if (!incident) {
    return signals.controllers;
  }
  return signals.controllers.filter(signal => {
    // 留置恢复只约束可能执行过本场指令的控制器：未配对设备仅在单控制器舱位
    // （即没有独立备用槽位）时阻断；已上报但样本与任何本场指令无关的备用机放行。
    if (signal.status === 'unpaired') {
      return signals.controllers.length === 1;
    }
    if (signal.status !== 'fresh') {
      return signal.sample?.commandId !== null;
    }
    return signal.sample.commandId !== null;
  });
}

export function displayReadiness(tx, zone, state, now) {
  const outputId = state.current ?
    (tx.get('session', state.current)?.output?.deviceId ?? null) : null;
  const signals = zoneSignals(tx, zone, now, outputId);
  const reasons = admissionReasons(state, signals, zone);
  const notices = signalReasons(signals, zone).filter(reason => !reasons.includes(reason));
  return {
    canOpen: reasons.length === 0,
    reasons,
    notices,
    signals,
  };
}
