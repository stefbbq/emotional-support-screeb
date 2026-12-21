import { Component } from '../../domain/components.ts'
import { Refusal } from '../../shared/refusal.ts'
import { actions } from '../../domain/actions.ts'
import { type BungieClient, type Membership, PendingProfile } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  gearSlots,
  inventoryComponents,
  occupied,
  requireCharacter,
  requireLoadout,
} from '../../domain/inventory/inventory.ts'
import type { SocketChange } from '../planning/sockets.ts'
import { observation, observeGear, started } from './equipment.ts'
import { type Journal, dispatch } from './operations.ts'
import { saveStyle, verifyLoadout } from './loadouts.ts'
import { delay, message } from '../../shared/runtime.ts'
import tuning from '../tuning.json' with { type: 'json' }

const RETRY_AFTER_MS = 2_000

export type BuildSelection = {
  itemIds?: string[]
  sockets?: SocketChange[]
}

export const checkEquipped = async (
  client: BungieClient,
  membership: Membership,
  profile: GearProfile,
  characterId: string,
  expected: BuildSelection,
  afterWrite?: number,
) => {
  requireCharacter(profile, characterId)
  const items = profile.characterEquipment?.data?.[characterId]?.items

  if (!items) throw new Error('Bungie did not report the equipped gear.')
  const equipped = new Set(items.map(({ itemInstanceId }) => itemInstanceId))
  const missingItems = (expected.itemIds ?? []).filter((id) => !equipped.has(id))
  const socketChanges = expected.sockets ?? []
  const socketItemIds = new Set(socketChanges.map(({ itemId }) => itemId).filter((id) => equipped.has(id)))
  // A newer, matching profile proves the exact installed sockets in one
  // observation. Incomplete or lagging components still need GetItem.
  const fresh = afterWrite !== undefined && Date.parse(profile.responseMintedTimestamp ?? '') > afterWrite

  const currentSockets = new Map(
    await Promise.all(
      [...socketItemIds].map(async (id) => {
        const reported = fresh && profile.itemComponents?.sockets?.data?.[id]?.sockets

        if (
          reported &&
          socketChanges
            .filter((s) => s.itemId === id)
            .every((s) => reported[s.socketIndex]?.plugHash === s.plugHash && reported[s.socketIndex]?.isEnabled === true)
        )
          return [id, reported] as const
        const item = await client.item<ItemDetails>(membership, id, [Component.ItemSockets])

        return [id, item.sockets?.data?.sockets] as const
      }),
    ),
  )

  const wrongSockets = []
  const inactiveSockets = []

  for (const change of socketChanges) {
    const socket = currentSockets.get(change.itemId)?.[change.socketIndex]

    if (!equipped.has(change.itemId) || socket?.plugHash !== change.plugHash) {
      wrongSockets.push({ ...change, observed: socket?.plugHash ?? null })
    } else if (socket.isEnabled === false) inactiveSockets.push(change)
  }

  return {
    observed: observation(profile, characterId),
    matches: !missingItems.length && !wrongSockets.length && !inactiveSockets.length,
    missingItems,
    wrongSockets,
    inactiveSockets,
  }
}

export const saveBuild = async (
  client: BungieClient,
  membership: Membership,
  characterId: string,
  slot: number,
  overwrite: boolean,
  expected: BuildSelection | undefined,
  journal: Journal,
  initial?: GearProfile,
) => {
  if (journal.data.writes.save) return { ...(await verifyLoadout(client, membership, journal)), verification: undefined }

  // For a build already active, use the same component set for the
  // final guard. A separately cached, older response cannot authorize a save.
  const components =
    journal.data.batchId && initial?.characterInventories
      ? [...inventoryComponents, Component.CharacterLoadouts, Component.ItemSockets]
      : journal.data.batchId && expected?.sockets?.length
        ? [Component.Characters, Component.CharacterEquipment, Component.CharacterLoadouts, Component.ItemSockets]
        : [Component.Characters, Component.CharacterEquipment, Component.CharacterLoadouts]

  const read = () => client.profile<GearProfile>(membership, components)

  const guard = (profile: GearProfile) => {
    const row = requireLoadout(profile, characterId, slot)

    if (occupied(row) && !overwrite)
      throw new Refusal('SLOT_UNAVAILABLE', 'That slot is occupied. Choose an empty slot or explicitly approve overwriting it.')
    if (journal.data.sources?.slot && journal.data.sources.slot !== JSON.stringify(row))
      throw new Error('Slot changed since preview. No snapshot was sent.')
    return row
  }

  const pending = (reason: string, verification?: Awaited<ReturnType<typeof checkEquipped>>) => ({
    saved: false,
    outcome: 'waiting' as const,
    verification,
    reason,
    retryAfterMs: RETRY_AFTER_MS,
    snapshotSent: false,
  })

  let profile = initial ?? (await read())

  if (!observeGear(journal.data, profile)) {
    if (!profile.responseMintedTimestamp) profile = await read()
    else return pending('Equipment read is stale or inconsistent. Checking again before saving.')
    if (!observeGear(journal.data, profile)) return pending('Waiting for a consistent equipment read.')
  }

  const row = guard(profile)
  const presets = await saveStyle(client, profile, characterId, slot, journal)

  const gearIds = (p: GearProfile) =>
    (p.characterEquipment?.data?.[characterId]?.items ?? [])
      .flatMap((i) =>
        i.itemInstanceId && (gearSlots[i.bucketHash] || expected?.itemIds?.includes(i.itemInstanceId)) ? [i.itemInstanceId] : [],
      )
      .sort()

  const selection = expected ?? { itemIds: gearIds(profile) }

  const unexpected = (p: GearProfile) =>
    journal.data.startGear &&
    Object.entries(observation(p, characterId).slots).some(
      ([slot, id]) => journal.data.startGear![slot] !== id && !selection.itemIds?.includes(id),
    )

  let verification

  for (const wait of journal.data.batchId ? [0] : tuning.waitsMs.saveReadback) {
    if (wait) {
      await delay(wait)
      profile = await read()
      if (!observeGear(journal.data, profile)) return pending('Waiting for a consistent equipment read.', verification)
    }

    if (unexpected(profile))
      return { saved: false, outcome: 'failed' as const, verification, reason: 'Unexpected gear equipped. Preview again before saving.' }
    verification = await checkEquipped(
      client,
      membership,
      profile,
      characterId,
      selection,
      journal.data.batchId ? journal.data.lastWriteAt : undefined,
    )
    if (verification.matches && !verification.inactiveSockets.length) break
  }

  if (
    verification?.missingItems.length &&
    started(journal.data, characterId) &&
    verification.missingItems.every(
      (id) =>
        Object.values(journal.data.startGear ?? {}).includes(id) ||
        journal.data.equips?.some((a) => a.items.some((i) => i.itemId === id)) ||
        journal.data.writes[`equip:${characterId}`],
    )
  )
    return pending('Equipped gear has not converged. No snapshot sent.', verification)
  if (!verification?.matches || verification.inactiveSockets.length)
    return {
      saved: false,
      outcome: 'failed' as const,
      verification,
      reason: 'Requested gear or sockets are not active. No snapshot was sent.',
    }
  const savedItems = gearIds(profile)

  profile = await read()
  if (!observeGear(journal.data, profile)) return pending('Final equipment read is inconsistent. No snapshot sent.', verification)
  const fresh = guard(profile)

  if (
    journal.data.batchId &&
    selection.sockets?.some((s) => {
      const current = profile.itemComponents?.sockets?.data?.[s.itemId]?.sockets[s.socketIndex]

      return current && (current.plugHash !== s.plugHash || current.isEnabled === false)
    })
  )
    return pending('Final profile has conflicting socket data. No snapshot sent.', verification)
  if (
    started(journal.data, characterId) &&
    selection.itemIds?.some((id) => !gearIds(profile).includes(id)) &&
    Object.entries(observation(profile, characterId).slots).every(
      ([slot, id]) => journal.data.startGear?.[slot] === id || savedItems.includes(id),
    )
  )
    return pending('Final check still shows earlier equipment. No snapshot sent.', verification)

  if (
    !savedItems.length ||
    JSON.stringify(savedItems) !== JSON.stringify(gearIds(profile)) ||
    JSON.stringify(fresh) !== JSON.stringify(row)
  ) {
    return { saved: false, outcome: 'failed' as const, verification, reason: 'Equipment or destination changed. Preview again.' }
  }

  journal.data.beforeSnapshot = JSON.stringify(fresh)
  journal.data.savedItems = savedItems
  journal.data.beforeMint = profile.responseMintedTimestamp
  journal.data.submittedAt = Date.now()

  try {
    await dispatch(client, journal, 'save', {
      path: actions.snapshotLoadout,
      body: {
        characterId,
        membershipType: membership.membershipType,
        loadoutIndex: slot - 1,
        ...presets,
      },
    })
  } catch (error) {
    if (error instanceof PendingProfile) throw error
    if (!journal.data.writes.save)
      return {
        saved: false,
        verification,
        outcome: 'failed' as const,
        stage: 'save',
        reason: message(error),
        next: 'Bungie declined the snapshot. Review the request before retrying the save only.',
      }
  }

  return {
    ...(await verifyLoadout(client, membership, journal, !journal.data.batchId)),
    verification,
    replacedExisting: occupied(row),
    verifiedAgainst: expected ? 'requested selection' : 'current equipment only',
  }
}
