import type { Operation } from '../execution/operations.ts';
import type { BatchEntry } from './batch.ts';

// Transitions are deterministic for a given observation and clock reading.
export function waiting(entry: BatchEntry, op:Operation, reason: string, ms: number, now: number) {
  entry = {...entry, reason, timing:structuredClone(entry.timing)};
  const key = JSON.stringify([entry.changed, op.equips?.length, Object.keys(op.writes).length, !!op.verifyOnly]);
  const remaining = entry.pendingSockets;
  if (entry.progressKey !== key || (remaining !== undefined && remaining < (entry.leastPending ?? Infinity))) {
    entry.leastPending = remaining;
    entry.progressKey = key;
    entry.progressAt = now;
    entry.waits = 0;
  }
  entry.waits++;
  ms = Math.max(ms,Math.min(8000,2000 * 2**Math.floor((entry.waits-1)/3)));
  if (now - entry.progressAt! >= 90000 || entry.waits > 60) {
    entry.status = 'paused';
    entry.reason = reason + ' No further progress. Check current gear and slot before resuming this collection.';
    return {entry,paused:true as const};
  } else {
    const delay = entry.timing.backoff ??= { calls: 0, ms: 0, errors: 0 };
    delay.calls++;
    delay.ms += ms;
    entry.status = 'waiting';
    return {entry,paused:false as const,next:now+ms};
  }
}

export function phase(key: string) {
  if (key.startsWith('transfer:') || key.startsWith('vault:')) return 'transfer';
  if (key.startsWith('equip:')) return 'equipment';
  if (key.startsWith('socket:')) return 'sockets';
  return key === 'save' ? 'save' : 'preparing';
}
