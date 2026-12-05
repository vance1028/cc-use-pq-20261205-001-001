import { conflict, digest, identifier, integer, oneOf, requiredKeys } from '../wire/values.js';

const ACTIONS = ['start', 'stop', 'prepare', 'release', 'resume', 'branch'];

function commandFields(value) {
  requiredKeys(value, [
    'id', 'session', 'generation', 'ordinal', 'action', 'expiresAt', 'attempt',
  ], ['program', 'durationMs', 'positionMs', 'branch', 'remainingMs', 'snapshot'], 'command');
  const action = oneOf(value.action, 'command.action', ACTIONS);
  const command = {
    id: identifier(value.id, 'command.id'),
    session: identifier(value.session, 'command.session'),
    generation: integer(value.generation, 'command.generation', 1),
    ordinal: integer(value.ordinal, 'command.ordinal', 1),
    action,
    expiresAt: integer(value.expiresAt, 'command.expiresAt'),
  };
  integer(value.attempt, 'command.attempt', 1);
  if (action === 'start') {
    command.program = identifier(value.program, 'command.program');
    command.durationMs = integer(value.durationMs, 'command.durationMs', 1, 7_200_000);
  } else if (action === 'prepare' || action === 'resume') {
    command.positionMs = integer(value.positionMs, 'command.positionMs', 0, 7_200_000);
    if (Object.hasOwn(value, 'branch')) {
      command.branch = value.branch === null ? null : identifier(value.branch, 'command.branch');
    }
    if (action === 'resume') {
      command.remainingMs = integer(value.remainingMs, 'command.remainingMs', 0, 7_200_000);
    }
    if (action === 'prepare' && Object.hasOwn(value, 'snapshot')) {
      command.snapshot = value.snapshot;
    }
  } else if (action === 'branch') {
    command.branch = identifier(value.branch, 'command.branch');
    command.positionMs = integer(value.positionMs, 'command.positionMs', 0, 7_200_000);
  } else if (action === 'release') {
    command.positionMs = integer(value.positionMs, 'command.positionMs', 0, 7_200_000);
    if (Object.hasOwn(value, 'branch')) {
      command.branch = value.branch === null ? null : identifier(value.branch, 'command.branch');
    }
  } else if (Object.hasOwn(value, 'program') || Object.hasOwn(value, 'durationMs')) {
    conflict('invalid_stop', 'Stop commands cannot carry a program or run duration');
  }
  return command;
}

function advance(media, clock) {
  if (media.mode !== 'running' || clock < media.runningUntil) {
    return false;
  }
  media.mode = 'idle';
  media.runningUntil = null;
  return true;
}

function observe(tx, media, clock) {
  const data = { mode: media.mode, commandId: media.commandId };
  if (media.mode === 'running' || media.mode === 'paused') {
    data.positionMs = media.positionMs;
    if (media.branch !== null) {
      data.branch = media.branch;
    }
  }
  return tx.enqueue('sample', clock, data);
}

// Replicates logical playback for commissioning. It has no physical actuator driver.
export class VirtualPlayback {
  constructor(spool) {
    if (spool.role !== 'controller') {
      throw new TypeError('Playback requires a controller spool');
    }
    this.spool = spool;
  }

  watchdog(clock) {
    integer(clock, 'watchdog clock');
    return this.spool.write(tx => {
      const media = tx.state.media;
      const at = Math.max(clock, media.lastTickAt ?? 0);
      media.lastTickAt = at;
      const expired = advance(media, at);
      return {
        expired,
        at,
        mode: media.mode,
        commandId: media.commandId,
        runningUntil: media.runningUntil,
      };
    });
  }

  observe(clock) {
    return this.spool.write(tx => {
      const media = tx.state.media;
      advance(media, Math.max(clock, media.lastTickAt ?? 0));
      return observe(tx, media, clock);
    });
  }

  apply(value, { observedAt, latestServerTime }) {
    const command = commandFields(value);
    integer(observedAt, 'observedAt');
    integer(latestServerTime, 'latestServerTime');
    return this.spool.write(tx => {
      if (command.generation !== tx.binding().generation) {
        return { status: 'wrong_generation' };
      }
      const media = tx.state.media;
      const advanced = advance(media, observedAt);
      if (command.ordinal < media.ordinal) {
        if (advanced) {
          observe(tx, media, observedAt);
        }
        return { status: 'superseded' };
      }
      if (command.ordinal === media.ordinal) {
        if (digest(command) !== media.lastCommand?.digest) {
          conflict('ordinal_conflict', 'A different instruction used the same command ordinal');
        }
        if (advanced) {
          observe(tx, media, observedAt);
        }
        return { status: 'duplicate', result: media.lastCommand.result };
      }
      let reason = null;
      if (latestServerTime >= command.expiresAt) {
        reason = 'Command validity elapsed';
      }
      if (!reason) {
        switch (command.action) {
          case 'start':
            if (media.mode !== 'idle') {
              reason = 'Playback is already running';
            }
            break;
          case 'prepare':
            if (media.mode !== 'idle') {
              reason = 'Standby player is not idle';
            }
            break;
          case 'release':
            if (media.mode === 'idle') {
              reason = 'No active output to release';
            }
            break;
          case 'resume':
            if (media.mode !== 'paused' && media.mode !== 'idle') {
              reason = 'Standby player cannot take output in its current mode';
            }
            break;
          case 'branch':
            if (media.mode !== 'running') {
              reason = 'Branch choices only apply while running';
            }
            break;
          case 'stop':
            break;
        }
      }
      tx.room(2);
      const result = reason ? 'rejected' : 'applied';
      if (!reason) {
        switch (command.action) {
          case 'start':
            media.commandId = command.id;
            media.mode = 'running';
            media.runningUntil = observedAt + command.durationMs;
            media.positionMs = 0;
            media.branch = null;
            break;
          case 'prepare':
            // 备机仅装载节目与已确认进度，不取得输出权，保持待机。
            media.prepared = {
              session: command.session,
              positionMs: command.positionMs,
              branch: command.branch ?? null,
              snapshot: command.snapshot ?? null,
              at: observedAt,
            };
            break;
          case 'release':
            // 主机冻结画面：暂停在最后确认位置，等待备机接续或停场。
            media.commandId = command.id;
            media.mode = 'paused';
            media.runningUntil = null;
            media.positionMs = command.positionMs;
            if (Object.hasOwn(command, 'branch')) {
              media.branch = command.branch;
            }
            break;
          case 'resume':
            // 备机从已确认位置接续；已生效的分支随 positionMs/branch 一起带过来，
            // 已展示过的分支开头不会重播。
            media.commandId = command.id;
            media.mode = 'running';
            media.runningUntil = observedAt + command.remainingMs;
            media.positionMs = command.positionMs;
            if (Object.hasOwn(command, 'branch')) {
              media.branch = command.branch;
            }
            break;
          case 'branch':
            media.branch = command.branch;
            media.commandId = command.id;
            break;
          case 'stop':
            media.mode = 'idle';
            media.runningUntil = null;
            media.commandId = command.id;
            break;
        }
      }
      media.ordinal = command.ordinal;
      media.lastCommand = { digest: digest(command), result };
      const ack = { commandId: command.id, result };
      if (reason) {
        ack.reason = reason;
      }
      const receipt = tx.enqueue('ack', observedAt, ack);
      const sample = observe(tx, media, observedAt);
      return { status: result, receipt, sample };
    });
  }
}
