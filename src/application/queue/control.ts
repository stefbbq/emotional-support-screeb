import { Refusal } from '../../shared/refusal.ts'
import type { Operation } from '../execution/operations.ts'
import { type Action, BATCH_VERSION, type Batch, type BatchEntry } from './batch.ts'
import { receipt } from './receipt.ts'
import { counters } from './metrics.ts'
import { HOUR_MS } from '../../shared/time.ts'

const FIRST_TICK_DELAY_MS = 300

// The rules for a player's decision about a collection: which decisions the collection's state allows, what
// approval a run needs, and what starting one changes. They read and change the batch in memory only, so the
// runner that stores it decides nothing about policy.

// Refuses a decision made against an older revision, or one this action cannot take.
export const admit = (b: Batch, action: Action, expectedRun?: string, replacement?: unknown) => {
  if (expectedRun && b.run?.id !== expectedRun) throw new Refusal('STALE_REVISION', 'This decision has been superseded.')
  if (b.version === BATCH_VERSION && b.status === 'blocked' && !expectedRun && (action === 'resume' || action === 'cancel'))
    throw new Error('Supply decision.revision from the current blocked batch.')
  if (replacement && action !== 'revise') throw new Error('Only revise accepts a replacement.')
  if (b.conflictSlot && (action === 'skip' || action === 'revise'))
    throw Error('Reconcile the saved slot or cancel before revising the collection.')
  if ((action === 'skip' || action === 'revise') && (!expectedRun || !['blocked', 'paused'].includes(b.status)))
    throw new Error('Supply the revision of the current paused or blocked run.')
}

// Checks that a stopped collection may start or resume and records approval of its vault moves.
// Returns whether this decision also approves the extra moves proposed for the current slot.
export const approveRun = (b: Batch, action: Action, expectedRun?: string, approveVaultMoves?: boolean) => {
  if (action === 'start' ? b.status !== 'preview' : !['paused', 'blocked'].includes(b.status))
    throw new Error(`This collection cannot ${action} from ${b.status}.`)

  if (b.conflictSlot && action === 'resume') {
    const conflict = b.entries.find((e) => e.slot === b.conflictSlot)

    if (conflict) {
      conflict.detailChecks = 0
      conflict.nextDetailCheck = 0
    }
  }

  const approving = action === 'resume' && approveVaultMoves === true

  if (approving && (!expectedRun || !receipt(b).decision?.vaultApproval))
    throw new Error('No matching vault proposal for this revision. Check the current queue.')

  if (b.entries.some((e) => e.vaultMoves?.length) && !b.vaultApproved) {
    if ((!b.makeRoom && !approveVaultMoves) || action !== 'start')
      throw new Error('Show the proposed vault moves and get player approval before starting with approveVaultMoves set to true.')
    b.vaultApproved = true
  }

  return approving
}

// Marks the collection as running under a new revision. Its hour starts at the first run, not at each resume.
export const beginRun = (b: Batch, run: string, now: number) => {
  b.started ??= now
  b.metricBaseline = counters(b)
  b.run = { id: run, created: now, updated: now }
  b.status = 'running'
  b.finished = undefined
  b.reason = undefined
  b.next = now + FIRST_TICK_DELAY_MS
  b.expires = b.started + HOUR_MS
  if (b.expires <= now) throw new Refusal('STALE_REVISION', 'Collection expired. Preview a new batch.')
}

// Adds the approved extra vault moves to the current slot's plan. Refuses if the plan moved on after they were
// proposed, so approval never covers a move the player did not see.
export const acceptVaultMoves = (b: Batch, current: BatchEntry, op: Operation | undefined) => {
  const changes = current.proposedMoves!

  if (
    !op ||
    op.batchId !== b.id ||
    op.selection.slot !== current.slot ||
    op.writes.save ||
    JSON.stringify(op.vaultMoves ?? []) !== JSON.stringify(current.vaultMoves ?? []) ||
    changes.some(
      (move) =>
        !op.selection.itemIds.includes(move.forItemId) ||
        op.selection.itemIds.includes(move.itemId) ||
        op.protectedIds?.includes(move.itemId) ||
        op.futureIds?.includes(move.itemId) ||
        op.writes[`vault:${move.itemId}`] ||
        op.vaultMoves?.some((m) => m.forItemId === move.forItemId || m.itemId === move.itemId),
    )
  )
    throw new Error('The vault plan changed. Review a new preview.')
  current.vaultMoves = op.vaultMoves = [...(op.vaultMoves ?? []), ...changes]
  b.vaultApproved = true
  return op
}
