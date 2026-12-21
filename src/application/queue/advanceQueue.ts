// Moves a running queue forward: confirms saved slots, then steps the next build.
import { Component } from '../../domain/components.ts'
import { freshness, savedEvidence } from '../execution/loadouts.ts'
import { type BungieClient, BungieThrottle } from '../../domain/game.ts'
import { type GearProfile } from '../../domain/inventory/inventory.ts'
import { type OperationStorage } from '../execution/operations.ts'
import { DETAIL_CHECK_DELAY_MS, stepBatch } from './stepBatch.ts'
import { type Batch, stopBatch } from './batch.ts'

export const MAX_DETAIL_CHECKS = 3

// One fresh loadout read covers all due slots. Never compare earlier slots
// with what happens to be equipped for the current build.
export const recheckSlots = async (b: Batch, client: BungieClient, store: OperationStorage) => {
  const pending = b.entries.filter((e) => e.status === 'confirmed' && e.unreportedPlugs && (e.detailChecks ?? 0) < MAX_DETAIL_CHECKS)
  const due = pending.filter((e) => (e.nextDetailCheck ?? 0) <= Date.now())

  if (due.length) {
    let profile: GearProfile | undefined
    let retry = 0

    try {
      profile = await client.profile<GearProfile>(b.member, [Component.Characters, Component.CharacterLoadouts])
    } catch (error) {
      if (error instanceof BungieThrottle) retry = error.retryAfterMs
      for (const e of due) e.detailError = 'Saved details unavailable.'
    }

    for (const e of due) {
      e.detailChecks = (e.detailChecks ?? 0) + 1
      e.nextDetailCheck = Date.now() + Math.max(retry, DETAIL_CHECK_DELAY_MS * 2 ** e.detailChecks)
      if (!profile) continue
      const op = await store.getPlan(e.id)

      if (!op || op.batchId !== b.id || op.selection.slot !== e.slot || !op.completed) continue
      const observed = freshness(profile, op)

      if (
        observed.freshness === 'stale' ||
        (e.confirmedMint && !(Date.parse(observed.profileMintedAt ?? '') >= Date.parse(e.confirmedMint)))
      )
        continue
      if (!profile.characterLoadouts?.data?.[b.characterId]?.loadouts[e.slot - 1]) continue
      const result = savedEvidence(op, profile)

      if (result.conflict && observed.freshness === 'newer') {
        b.conflictSlot = e.slot
        e.detailError = result.conflict
        stopBatch(b, 'paused', result.conflict)
        return true
      }

      if (!result.readback) continue
      e.verifiedPlugs = result.readback.confirmedPlugs
      e.unreportedPlugs = result.readback.unreportedPlugs
      e.confirmedMint = observed.profileMintedAt
      delete e.detailError
      if (b.conflictSlot === e.slot && !e.unreportedPlugs) delete b.conflictSlot
    }

    if (retry) {
      b.next = Date.now() + retry
      return true
    }
  }

  if (b.conflictSlot) {
    stopBatch(b, 'paused', 'Recheck this slot before continuing.')
    return true
  }

  if (b.index < b.entries.length) return false
  const left = pending.filter((e) => e.unreportedPlugs && (e.detailChecks ?? 0) < MAX_DETAIL_CHECKS)

  if (left.length) b.next = Math.min(...left.map((e) => e.nextDetailCheck ?? Date.now()))
  else stopBatch(b, 'completed')
  return true
}

// The durable runner owns scheduling and terminal notification. A completed
// mutation sequence can still have read-only checks left before its receipt.
export const advanceQueue = async (b: Batch, base: BungieClient, store: OperationStorage) => {
  if (b.status !== 'running' || (await recheckSlots(b, base, store))) return
  const expires = b.expires

  await stepBatch(b, base, store)
  if (b.index !== b.entries.length || (b.status as string) !== 'completed') return
  const pending = b.entries.filter((e) => e.unreportedPlugs && (e.detailChecks ?? 0) < MAX_DETAIL_CHECKS)

  if (!pending.length) return
  b.status = 'running'
  b.expires = expires
  delete b.finished
  b.next = Math.min(...pending.map((e) => e.nextDetailCheck ?? Date.now()))
}
