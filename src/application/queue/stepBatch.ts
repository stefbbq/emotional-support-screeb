// Runs one step of the build at the front of a queue.
import { ErrorCode } from '../../domain/enums.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { waiting } from './transitions.ts'
import { measure, timedClient } from './simulation.ts'
import { type BungieClient, BungieRejection, BungieThrottle, PendingProfile, ProfileReadError } from '../../domain/game.ts'
import { applyBuild } from '../execution/crafting.ts'
import { isWaiting } from '../execution/step.ts'
import { MAX_SPACE_REJECTIONS, type Operation, type OperationStorage, openJournal, persist } from '../execution/operations.ts'
import { type VaultMove } from '../planning/vault.ts'
import { type Batch, stopBatch } from './batch.ts'

export const RETRY_AFTER_MS = 2_000

export const DETAIL_CHECK_DELAY_MS = 2_000

export const MAX_PROFILE_FAILURES = 3

export const PROFILE_RETRY_MS = 2_000

// Only a definitive refusal allows a new insert. A fallback must still pass
// the normal compatibility, source and free-insertion checks on the next tick.
export const useApprovedShader = (op: Operation, failed: { itemId: string; socketIndex: number; plugHash: number; error: string }) => {
  if (op.writes.save || op.writes[`socket:${failed.itemId}:${failed.socketIndex}`]) return false

  const change = op.selection.sockets.find(
    (s) => s.itemId === failed.itemId && s.socketIndex === failed.socketIndex && s.plugHash === failed.plugHash,
  )

  if (!change?.fallbackShader || cosmetic(change.plugHash)?.kind !== 'shader' || cosmetic(change.fallbackShader)?.kind !== 'shader')
    return false
  ;(op.shaderSwaps ??= []).push({ ...change, replacement: change.fallbackShader, reason: failed.error })
  change.plugHash = change.fallbackShader
  delete change.fallbackShader
  return true
}

export const stepBatch = async (b: Batch, base: BungieClient, store: OperationStorage) => {
  if (b.status !== 'running' || b.index >= b.entries.length) return
  const entry = b.entries[b.index]
  const op = await store.getPlan(entry.id)

  if (
    !op ||
    op.batchId !== b.id ||
    op.membershipId !== b.member.membershipId ||
    op.selection.characterId !== b.characterId ||
    op.selection.slot !== entry.slot ||
    op.expiresAt <= Date.now()
  )
    return stopBatch(b, 'blocked', 'Plan expired or changed. Preview a new collection.')
  if (
    (op.vaultMoves?.length || entry.vaultMoves?.length) &&
    (!b.vaultApproved || JSON.stringify(op.vaultMoves) !== JSON.stringify(entry.vaultMoves))
  )
    return stopBatch(b, 'blocked', 'The vault moves are unapproved or changed. Review a new preview.')
  op.makeRoom = b.makeRoom === true
  if (op.automaticMoves?.length && !op.makeRoom)
    return stopBatch(b, 'blocked', 'Automatic vault permission is missing. Review the collection.')
  // Keep one monotonic cursor for this collection, including reads made
  // between journal writes. Unrelated browsing never moves this cursor.
  const prior = b.entries[b.index - 1]

  const latest = () =>
    Math.max(
      0,
      ...[op.profileMint, op.latestGear?.mintedAt, entry.lastProfile?.mintedAt, prior?.lastProfile?.mintedAt, prior?.confirmedMint]
        .map((t) => Date.parse(t ?? ''))
        .filter(Number.isFinite),
    )

  const recordWrites = () => {
    entry.writes = { ...op.writes }
    entry.socketErrors = op.socketErrors?.map((issue) => ({
      ...issue,
      outcome:
        op.writes[issue.key] === 'accepted' &&
        !op.shaderSwaps?.some((swap) => swap.plugHash === issue.plugHash && issue.key === 'socket:' + swap.itemId + ':' + swap.socketIndex)
          ? 'recovered'
          : issue.outcome,
    }))
    entry.shaderSwaps = op.shaderSwaps
    entry.vaulted = op.vaulted
    entry.automaticMoves = op.automaticMoves
    entry.changed = Object.entries(op.writes).filter(([key, value]) => key.startsWith('socket:') && value === 'accepted').length
  }

  const previousMint = op.profileMint
  const verifying = op.verifyOnly

  let attemptedComponents: string | undefined

  const client = timedClient(
    base,
    entry.timing,
    (components, mintedAt, stale) => {
      attemptedComponents = components
      const failed = entry.profileFailure?.components

      if (failed && (failed === components || components.startsWith(`${failed},`))) delete entry.profileFailure
      const stamp = Date.parse(mintedAt ?? '')
      const floor = latest()

      if (floor && (!Number.isFinite(stamp) || stamp < floor)) {
        if (stale) return
        throw new PendingProfile('Bungie returned an older copy of your gear. Waiting for an update.', {
          observed: mintedAt,
          latest: new Date(floor).toISOString(),
          lastWrite: op.lastWriteAt,
          ageMs: Number.isFinite(stamp) ? Math.max(0, Date.now() - stamp) : undefined,
        })
      }

      if (Number.isFinite(stamp)) op.profileMint = mintedAt
      entry.lastProfile = { components, mintedAt, readAt: Date.now() }
    },
    entry.freshness ? entry.waits : 0,
  )

  const lastWait = entry.waitLog?.at(-1)

  if (lastWait && lastWait.elapsedMs === undefined) lastWait.elapsedMs = Date.now() - lastWait.started
  entry.started ??= Date.now()
  entry.attempts++
  entry.status = 'running'
  const journal = openJournal(entry.id, op, store)

  const wait = (reason: string, ms: number) => {
    const transition = waiting(entry, op, reason, ms, Date.now())

    const latestWait = transition.entry.waitLog?.at(-1)

    if (latestWait && !transition.paused && attemptedComponents) latestWait.components = attemptedComponents
    Object.assign(entry, transition.entry)
    if (transition.paused) stopBatch(b, 'paused', entry.reason)
    else b.next = transition.next
  }

  try {
    entry.stage = op.writes.save ? 'readback' : op.verifyOnly ? 'verify' : 'preparing'

    const result = await measure(entry.timing, 'execution', () =>
      applyBuild(client, b.member, { ...op.selection, preview: false }, journal, true),
    )

    recordWrites()
    entry.freshness =
      op.writes.save && result.freshness === 'stale'
        ? { observed: result.profileMintedAt, latest: op.profileMint, lastWrite: op.submittedAt }
        : undefined
    if (result.status === 'saved') delete entry.recovery
    delete entry.vaultReview
    delete entry.proposedMoves

    if (result.proposedMoves?.length) {
      entry.proposedMoves = result.proposedMoves
      entry.vaultReview = true
    } else if (result.problems) {
      entry.proposedMoves = result.problems.flatMap((p) => ('suggestion' in p && p.suggestion ? [p.suggestion as VaultMove] : []))
    }

    entry.stage = result.stage ?? 'gear'
    entry.priorSocketRead = result.priorSocketRead === true
    entry.pendingSockets = result.pendingSockets

    const reason =
      result.reason || result.error || result.failed?.error || result.problems?.[0]?.reason || 'Check current gear before resuming.'

    entry.check = {
      observed: op.latestGear,
      freshReads: op.freshReads,
      equips: op.equips,
      snapshotSent: !!(op.submittedAt || op.writes.save),
      expectedIds: op.selection.itemIds,
      kind: op.retryAfterMs
        ? 'throttle'
        : result.status === 'saved'
          ? 'confirmed'
          : result.status === 'blocked'
            ? 'blocked'
            : op.equips?.at(-1)?.items.some((r) => r.code && r.code !== 1)
              ? 'rejected'
              : op.writes.save || isWaiting(result)
                ? 'readback'
                : 'continuing',
    }

    if (result.status === 'blocked' && result.failed?.code === ErrorCode.SocketActionRefused && useApprovedShader(op, result.failed)) {
      entry.shaderSwaps = op.shaderSwaps
      await persist(journal)
      entry.reason = 'Bungie declined the shader. Checking the approved alternative.'
      b.next = Date.now()
      return
    }

    if (result.status === 'saved') op.completed = true
    await persist(journal)

    if (result.status === 'saved') {
      if (result.readback) {
        entry.verifiedPlugs = result.readback.confirmedPlugs
        entry.unreportedPlugs = result.readback.unreportedPlugs
        if (entry.unreportedPlugs) entry.nextDetailCheck = Date.now() + DETAIL_CHECK_DELAY_MS
      }

      entry.submittedAt = op.submittedAt
      entry.confirmedMint = result.profileMintedAt
      entry.stage = 'confirmed'
      entry.status = 'confirmed'
      entry.reason = undefined
      entry.ended = Date.now()
      b.index++
      if (b.index === b.entries.length) stopBatch(b, 'completed')
      else b.next = Date.now()
    } else if (isWaiting(result)) {
      wait(reason, Math.max(result.retryAfterMs, op.retryAfterMs ?? 0))
    } else if (result.status === 'continue') {
      entry.reason = undefined
      entry.waits = 0
      b.next = Date.now()
    } else if (op.writes.save || op.retryAfterMs) {
      const ms = Math.max(op.retryAfterMs ?? 0, RETRY_AFTER_MS)

      delete op.retryAfterMs
      await persist(journal)
      wait(reason, ms)
    } else {
      entry.status = 'blocked'
      entry.reason = reason
      stopBatch(b, 'blocked', reason)
    }
  } catch (error) {
    recordWrites()
    delete entry.priorSocketRead
    if (op.writes.save) entry.stage = 'readback'
    else if (op.verifyOnly) entry.stage = 'verify'
    else if (Object.keys(op.writes).some((k) => k.startsWith('socket:'))) entry.stage = 'sockets'
    else if (op.equips?.length) entry.stage = 'equipment'
    else if (Object.keys(op.writes).some((k) => /^(transfer|vault):/.test(k))) entry.stage = 'transfer'
    entry.check = {
      observed: op.latestGear,
      equips: op.equips,
      expectedIds: op.selection.itemIds,
      snapshotSent: !!(op.submittedAt || op.writes.save),
      kind: error instanceof BungieRejection ? 'rejected' : 'readback',
    }
    if (!(error instanceof PendingProfile)) entry.freshness = undefined

    if (error instanceof ProfileReadError) {
      const consecutive = (entry.profileFailure?.components === error.components ? entry.profileFailure.consecutive : 0) + 1

      entry.profileFailure = { components: error.components, message: error.message, consecutive }
      const reason = `Profile request failed (${consecutive}/${MAX_PROFILE_FAILURES}). ${error.message}`

      if (consecutive < MAX_PROFILE_FAILURES) return wait(reason, PROFILE_RETRY_MS * consecutive)
      entry.status = 'blocked'
      entry.check.kind = 'blocked'
      entry.reason = reason
      return stopBatch(b, 'blocked', reason)
    }

    if (error instanceof PendingProfile) {
      if (op.profileMint !== previousMint || op.verifyOnly !== verifying) await persist(journal)
      entry.freshness = {
        ...error.details,
        latest: error.details.latest ?? op.profileMint,
      }
      // A newly acknowledged move may be visible in the next profile view.
      // Only shorten the first check. Repeated stale reads keep full backoff.
      const progressing = entry.stage === 'transfer' || entry.stage === 'equipment'

      return wait(error.message, progressing && !Object.values(op.writes).includes('sent') ? RETRY_AFTER_MS / 2 : RETRY_AFTER_MS)
    }

    if (error instanceof BungieRejection && error.code === ErrorCode.NoRoomInDestination) {
      entry.stage = 'transfer'
      entry.recovery = 'Inventory full (1642). Rechecking locations and capacity before retrying approved transfers.'
      if (!Object.values(op.spaceRejections ?? {}).some((count) => count >= MAX_SPACE_REJECTIONS))
        return wait(entry.recovery, RETRY_AFTER_MS)
    }

    if (error instanceof BungieThrottle) {
      entry.check.kind = 'throttle'
      return wait(error.message, error.retryAfterMs)
    }

    entry.status = 'blocked'
    entry.reason = error instanceof Error ? error.message : 'Build interrupted. Check current gear.'
    stopBatch(b, 'blocked', entry.reason)
  }
}
