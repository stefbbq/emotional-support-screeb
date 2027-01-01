import type { Batch, BatchEntry } from './batch.ts'
import type { summary } from './receipt.ts'
import type { VaultMove } from '../planning/vault.ts'

export const vaultQuestion = (moves: VaultMove[]) => {
  const names = moves.map((m) => {
    const notes = [m.locked ? 'locked' : '', m.savedSlots.length ? `used in slots ${m.savedSlots.join(', ')}` : ''].filter(Boolean)

    return m.name + (notes.length ? ` (${notes.join(', ')})` : '')
  })

  return `Move ${names.join(' and ')} to the vault for ${moves.map((m) => m.incoming).join(' and ')}?`
}

const savedSlots = (slots: number[]) => {
  if (!slots.length) return 'No slots saved yet.'
  if (slots.length === 1) return `Saved slot ${slots[0]}.`
  const consecutive = slots.every((s, i) => s === slots[0] + i)

  return `Saved slots ${consecutive ? `${slots[0]} through ${slots.at(-1)}` : slots.join(', ')}.`
}

const explanation = (entry: BatchEntry, reason?: string) => {
  if (entry.freshness || /stale or conflicting|older copy|has not converged/.test(reason ?? ''))
    return 'Bungie is still showing older gear, so I can’t verify the changes yet.'
  if (entry.profileFailure) return 'Bungie couldn’t return your gear after several tries.'
  if (/paused by player|stopped by player/i.test(reason ?? '')) return ''
  return reason?.split(' No further progress.')[0] ?? ''
}

export const progressMessage = (b: Batch, confirmed: number[], current?: BatchEntry, moves?: VaultMove[]) => {
  const saved = savedSlots(confirmed)

  if (b.status === 'completed' || !current) return saved

  if (moves?.length) {
    const issue = moves.length === 1 ? `Your ${moves[0].slot} inventory is full.` : 'Your inventory is full.'

    return `${confirmed.length ? `${saved} ` : ''}I paused before saving slot ${current.slot}. ${issue}`
  }

  if (b.status === 'running')
    return [saved, `Working on slot ${current.slot}.`, explanation(current, current.reason)].filter(Boolean).join(' ')
  const action = b.status === 'cancelled' ? 'Cancelled' : b.status === 'blocked' ? 'Blocked' : 'Paused'
  const sent = current.writes?.save || current.check?.snapshotSent

  const state = !sent
    ? 'No save sent for this slot.'
    : current.writes?.save
      ? 'The save was sent and remains unconfirmed.'
      : 'Bungie declined the save.'

  const why = b.status === 'cancelled' ? '' : explanation(current, b.reason)

  return [saved, `${action} at slot ${current.slot}.`, why, state].filter(Boolean).join(' ')
}

// Leave the full diagnostic receipt available on demand. Repeated progress
// checks should cost roughly the same for one slot as for a collection of ten.
export const progressView = (run: ReturnType<typeof summary>, full = false) => {
  const { outcome, monitoring, nextStep, status, confirmed, total, batchId, nextCheck } = run

  if (full || !outcome) return run
  if (status !== 'running')
    return {
      batchId,
      status,
      confirmed,
      total,
      outcome,
      revision: outcome.run?.id,
      decision: outcome.decision,
      reason: run.reason,
      expiresAt: run.expiresAt,
    }
  const { confirmedSlots, outstandingSlots, message, current } = outcome

  return {
    batchId,
    status,
    revision: outcome.run?.id,
    confirmed,
    total,
    monitoring,
    nextStep,
    nextCheck,
    outcome: {
      message,
      confirmedSlots,
      outstandingSlots,
      detailStatus: outcome.detailStatus,
      unverifiedSlots: outcome.unverifiedSlots,
      current: current && {
        slot: current.slot,
        stage: current.stage,
        reason: current.reason,
        acceptedTransfers: current.acceptedTransfers,
        equipAttempts: current.equipAttempts,
        acceptedSockets: current.acceptedSockets,
        plannedSockets: current.plannedSockets,
        snapshotSent: current.check?.snapshotSent ?? false,
      },
    },
  }
}
