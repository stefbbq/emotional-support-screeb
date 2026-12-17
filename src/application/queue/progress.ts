import type { Batch, BatchEntry, summary } from './batch.ts';

function savedSlots(slots: number[]) {
  if (!slots.length) return 'No slots saved yet.';
  if (slots.length===1) return 'Saved slot '+slots[0]+'.';
  const consecutive = slots.every((s,i)=>s===slots[0]+i);
  return 'Saved slots '+(consecutive ? slots[0]+' through '+slots.at(-1) : slots.join(', '))+'.';
}

function explanation(entry: BatchEntry, reason?: string) {
  if (entry.freshness || /stale or conflicting|older copy|has not converged/.test(reason ?? ''))
    return 'Bungie is still showing older gear, so I can’t verify the changes yet.';
  if (entry.profileFailure) return 'Bungie couldn’t return your gear after several tries.';
  if (/paused by player|stopped by player/i.test(reason ?? '')) return '';
  return reason?.split(' No further progress.')[0] ?? '';
}

export function progressMessage(b: Batch, confirmed: number[], current?: BatchEntry) {
  const saved = savedSlots(confirmed);
  if (b.status==='completed' || !current) return saved;
  if (b.status==='running') return [saved,'Working on slot '+current.slot+'.',explanation(current,current.reason)].filter(Boolean).join(' ');
  const action = b.status==='cancelled' ? 'Cancelled' : b.status==='blocked' ? 'Blocked' : 'Paused';
  const sent = current.writes?.save || current.check?.snapshotSent;
  const state = !sent ? 'No save sent for this slot.' :
    current.writes?.save ? 'The save was sent and remains unconfirmed.' : 'Bungie declined the save.';
  const why = b.status==='cancelled' ? '' : explanation(current,b.reason);
  return [saved,action+' at slot '+current.slot+'.',why,state].filter(Boolean).join(' ');
}

// Leave the full diagnostic receipt available on demand. Repeated progress
// checks should cost roughly the same for one slot as for a collection of ten.
export function progressView(run: ReturnType<typeof summary>, full = false) {
  const {outcome, monitoring, nextStep, status, confirmed, total, batchId, nextCheck} = run;
  if (full || status!=='running' || !outcome) return run;
  const {confirmedSlots,outstandingSlots,message,current} = outcome;
  return {batchId,status,confirmed,total,monitoring,nextStep,nextCheck,
    outcome:{message,confirmedSlots,outstandingSlots,current:current && {
      slot:current.slot,stage:current.stage,reason:current.reason,
      snapshotSent:current.check?.snapshotSent ?? false,
    }}};
}
