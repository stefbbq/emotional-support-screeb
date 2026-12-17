import type { Operation } from '../execution/operations.ts';
import type { BatchEntry } from './batch.ts';

// Extend observation for an older timestamp or a recognized prior socket.
// A missing acknowledgement or a genuine conflict keeps the usual
// no-progress budget. The next tick still runs all normal guards.
export function staleReadBudget(entry: BatchEntry, op: Operation) {
  const observed = Date.parse(entry.freshness?.observed ?? '');
  const prior = Date.parse(entry.freshness?.latest ?? '');
  const write = entry.freshness?.lastWrite ?? op.submittedAt ?? op.lastWriteAt ?? 0;
  const stale = Number.isFinite(observed) && (observed < prior || observed < write);
  if (op.socketHistory && entry.priorSocketRead) return 330000;
  if (!stale) return 90000;
  // Once a snapshot was sent, only readback may run, even on lost replies.
  if (op.writes.save) return 330000;
  if (Object.values(op.writes).includes('sent') || op.equips?.some(a=>a.items.some(i=>i.code!==1))) return 90000;
  return 330000;
}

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
  const idle = now - entry.progressAt!;
  const budget = staleReadBudget(entry,op);
  if (idle >= 90000 && idle < budget) ms = Math.max(ms, 12000);
  if (idle >= budget || entry.waits > 60) {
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
