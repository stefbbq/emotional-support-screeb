import { actions } from '../../domain/actions.ts'
import { Component } from '../../domain/components.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership } from '../../domain/game.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { type GearProfile, type ItemDetails, inventoryComponents } from '../../domain/inventory/inventory.ts'
import { delay, message } from '../../shared/runtime.ts'
import type { SocketChange } from '../planning/sockets.ts'
import { type Journal, dispatch, persist } from './operations.ts'
import { planBuildSockets } from './planSockets.ts'
import { socketKey } from './socketChecks.ts'

const RETRY_AFTER_MS = 2_000
const WRITE_SPACING_MS = 550

export const setBuildSockets = async (
  client: BungieClient,
  membership: Membership,
  characterId: string,
  changes: SocketChange[],
  preview: boolean,
  journal?: Journal,
  expected?: Record<string, number>,
) => {
  const profile = await client.profile<GearProfile>(membership, [
    ...inventoryComponents,
    Component.ProfileCurrencies,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
  ])

  const prepared = await planBuildSockets(client, membership, characterId, changes, profile, [], journal)

  if (prepared.pending.length) return { complete: false, pending: prepared.pending, installed: [], retryAfterMs: RETRY_AFTER_MS }
  if (preview || !prepared.ready) return { preview, ...prepared, ...(!prepared.ready && { complete: false }) }

  if (expected) {
    const equipped = new Set(profile.characterEquipment?.data?.[characterId]?.items.map((i) => i.itemInstanceId))

    if (prepared.plan.some((p) => !equipped.has(p.itemId) || expected[`${p.itemId}:${p.socketIndex}`] !== p.previousPlug))
      throw Error('Equipped armor or cosmetics changed. Preview the outfit again.')
  }

  if (journal) journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map((p) => [socketKey(p), p.previousPlug]))
  const result = await writeBuildSockets(client, membership, characterId, prepared.plan, Infinity, Infinity, journal)

  if (journal && result.complete) {
    const check = await planBuildSockets(client, membership, characterId, changes, profile, [], journal)

    journal.data.completed = check.ready && !check.pending.length && check.plan.every((p) => p.alreadyInstalled)
    await persist(journal)
    if (!journal.data.completed) return { ...result, complete: false, pending: check.pending, retryAfterMs: RETRY_AFTER_MS }
  }

  return result
}

export const writeBuildSockets = async (
  client: BungieClient,
  membership: Membership,
  characterId: string,
  plan: Awaited<ReturnType<typeof planBuildSockets>>['plan'],
  maxWrites = Infinity,
  deadline = Infinity,
  journal?: Journal,
) => {
  // Avoid stranding the last mod of every item at a work-slice boundary.
  // The input already releases energy before spending it on each item.
  const pending = plan.filter((change) => !change.alreadyInstalled)

  if (journal) {
    const order = new Map([...new Set(pending.map((c) => c.itemId))].map((id, i) => [id, i]))

    pending.sort((a, b) => order.get(a.itemId)! - order.get(b.itemId)!)
  }

  const installed: typeof pending = []
  const deferred = new Set<string>()
  let nextWriteAt = 0
  // Bungie can return the updated item with the insert. Trust only the latest
  // matching instance in this slice and never substitute it for final verification.
  const returned = new Map<string, ItemDetails>()

  const insert = (change: SocketChange) =>
    dispatch<{ item?: ItemDetails }>(client, journal, socketKey(change), {
      path: actions.insertPlug,
      body: {
        characterId,
        membershipType: membership.membershipType,
        itemId: change.itemId,
        plug: { socketArrayType: 0, socketIndex: change.socketIndex, plugItemHash: change.plugHash },
      },
    })

  for (const change of pending.slice(0, maxWrites)) {
    if (Date.now() >= deadline || nextWriteAt >= deadline) break
    if (deferred.has(change.itemId)) continue

    try {
      const wait = nextWriteAt - Date.now()

      if (wait > 0) await delay(wait)

      // Wait for an energy-releasing swap to become visible before a
      // dependent increase. Unrelated pieces may continue in this slice.
      if (change.mod && change.mod.delta > 0) {
        const freed = installed.filter((p) => p.itemId === change.itemId && p.mod && p.mod.delta < 0)

        if (freed.length) {
          const item = returned.get(change.itemId)

          const ready = item?.reusablePlugs?.data?.plugs[change.socketIndex]?.some(
            (p) => p.plugItemHash === change.plugHash && p.canInsert === true && !p.insertFailIndexes?.length,
          )

          const confirmed = item?.sockets?.data?.sockets

          const live =
            item &&
            ready &&
            confirmed &&
            confirmed[change.socketIndex]?.plugHash === change.previousPlug &&
            freed.every((p) => confirmed[p.socketIndex]?.plugHash === p.plugHash)
              ? item
              : await client.item<ItemDetails>(membership, change.itemId, [Component.ItemSockets, Component.ItemReusablePlugs])

          const sockets = live.sockets?.data?.sockets

          if (freed.some((p) => sockets?.[p.socketIndex]?.plugHash !== p.plugHash)) {
            deferred.add(change.itemId)
            continue
          }

          const current = sockets?.[change.socketIndex]
          const choice = live.reusablePlugs?.data?.plugs[change.socketIndex]?.find((c) => c.plugItemHash === change.plugHash)

          if (
            current?.plugHash !== change.previousPlug ||
            current?.isEnabled === false ||
            choice?.canInsert === false ||
            choice?.insertFailIndexes?.length
          )
            throw new Error('Mod eligibility changed after freeing energy. Inspect the piece before continuing.')
        }
      }

      nextWriteAt = Date.now() + WRITE_SPACING_MS
      let response

      try {
        response = await insert(change)
      } catch (error) {
        // This rejection means Bungie did not run the write. A timeout can have an unknown outcome.
        if (!(error instanceof BungieThrottle) || error.retryAfterMs > RETRY_AFTER_MS || Date.now() + error.retryAfterMs >= deadline)
          throw error
        await delay(error.retryAfterMs)
        nextWriteAt = Date.now() + WRITE_SPACING_MS
        response = await insert(change)
      }

      const updated = response?.item

      if (
        updated?.item?.data?.itemInstanceId === change.itemId &&
        updated.sockets?.data?.sockets[change.socketIndex]?.plugHash === change.plugHash
      )
        returned.set(change.itemId, updated)
      else returned.delete(change.itemId)
      installed.push(change)
    } catch (error) {
      return {
        complete: false,
        installed,
        failed: {
          ...change,
          plugName: catalogPlug(change.plugHash)?.name ?? cosmetic(change.plugHash)?.name,
          code: error instanceof BungieRejection ? error.code : undefined,
          error: message(error),
        },
        recheckSockets: true,
      }
    }
  }

  const remaining = pending.length - installed.length

  return {
    complete: remaining === 0,
    installed,
    remaining,
    waitingForEnergy: deferred.size,
    alreadyInstalled: plan.filter((change) => change.alreadyInstalled),
  }
}
