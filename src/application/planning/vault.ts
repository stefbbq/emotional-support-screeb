import scoring from '../../domain/scoring.json' with { type: 'json' }
import { ItemType, TRANSFER_BLOCKED } from '../../domain/enums.ts'
import { savedSlots as savedUses } from '../../domain/loot/rolls.ts'
import { GEAR_BUCKET_SIZE, destinationSpace, vaultSpace } from '../../domain/equipment/capacity.ts'
import type { BungieClient, Definition } from '../../domain/game.ts'
import { type GearProfile, type OwnedItem, gearSlots, itemDefinition, listOwned } from '../../domain/inventory/inventory.ts'
import type { Operation } from '../execution/operations.ts'

export const vaultBucket = 138197802
export type VaultMove = {
  itemId: string
  itemHash: number
  name: string
  bucket: number
  slot: string
  forItemId: string
  incoming: string
  locked: boolean
  savedSlots: number[]
  usedAgain: boolean
  displaced: boolean
}
export type SpacePreferences = {
  keep: Set<string>
  future: Set<string>
  displaced: Set<string>
}
export type Incoming = { item: OwnedItem; definition: Definition; slot: string; moving: boolean }
export type Step = { item: OwnedItem; move?: VaultMove }
const keep = scoring.vault
const gearTypes: readonly number[] = [ItemType.Armor, ItemType.Weapon]

type SpacePlan = {
  steps: Step[]
  proposed?: VaultMove[]
  problem?: { itemId: string; reason: string; suggestion?: VaultMove }
  waiting?: string
}

export const vaultCount = (profile: GearProfile) => {
  return profile.profileInventory?.data?.items.filter((i) => i.bucketHash === vaultBucket).length ?? 0
}

const candidate = async (
  client: BungieClient,
  profile: GearProfile,
  characterId: string,
  bucket: number,
  incoming: Incoming,
  exclude: Set<string>,
  preferences?: SpacePreferences,
): Promise<VaultMove | undefined> => {
  const uses = savedUses(profile)
  const saved = profile.characterLoadouts?.data?.[characterId]?.loadouts ?? []

  const choices = [...listOwned(profile).values()]
    .flatMap((item) => {
      const id = item.itemInstanceId

      if (
        item.location !== 'inventory' ||
        item.characterId !== characterId ||
        item.bucketHash !== bucket ||
        exclude.has(id) ||
        preferences?.keep.has(id) ||
        preferences?.future.has(id) ||
        (item.transferStatus ?? 0) & TRANSFER_BLOCKED
      )
        return []
      const savedSlots = saved.flatMap((s, n) => (s.items.some((i) => i.itemInstanceId === id) ? [n + 1] : []))
      const locked = !!((item.state ?? 0) & 1)
      const usedAgain = preferences?.future.has(id) ?? false
      const displaced = preferences?.displaced.has(id) ?? false

      const score =
        Number(usedAgain) * keep.usedAgain + Number(locked) * keep.locked + Number(uses.uses.has(id)) * keep.saved + Number(!displaced)

      return [{ item, savedSlots, locked, usedAgain, displaced, score }]
    })
    .sort((a, b) => a.score - b.score || a.item.itemInstanceId.localeCompare(b.item.itemInstanceId))

  for (const { item, savedSlots, locked, usedAgain, displaced } of choices) {
    const def = await (client.transferDefinition?.(item.itemHash) ?? client.definition(itemDefinition, item.itemHash))

    if (!def || def.nonTransferrable || !gearTypes.includes(def.itemType ?? 0) || def.inventory?.bucketTypeHash !== bucket) continue
    return {
      itemId: item.itemInstanceId,
      itemHash: item.itemHash,
      name: def.displayProperties?.name ?? item.itemInstanceId,
      bucket,
      slot: incoming.slot,
      forItemId: incoming.item.itemInstanceId,
      incoming: incoming.definition.displayProperties?.name ?? incoming.item.itemInstanceId,
      locked,
      savedSlots,
      usedAgain,
      displaced,
    }
  }
}

// Simulate peak vault occupancy in actual transfer order. A withdrawal with a
// free destination can create the space needed for the next swap. A transfer
// from another character temporarily uses an additional vault slot.
export const planTransfers = async (
  client: BungieClient,
  profile: GearProfile,
  characterId: string,
  selected: Incoming[],
  op?: Operation,
  planning?: SpacePreferences,
): Promise<SpacePlan> => {
  const moving = selected.filter((s) => s.moving)
  const steps: Step[] = []
  const proposed: VaultMove[] = []

  if (!moving.length) return { steps }
  const carried = profile.characterInventories?.data?.[characterId]?.items

  if (!carried) return { steps, problem: { itemId: '', reason: 'Character inventory is unavailable. Refresh the preview.' } }
  const selectedIds = new Set(selected.map((s) => s.item.itemInstanceId))

  const rows = await Promise.all(
    moving.map(async (incoming) => {
      const bucket = incoming.definition.inventory?.bucketTypeHash ?? 0
      const gear = gearSlots[bucket] && incoming.slot !== 'subclass'
      const reported = bucket ? (await client.definition('DestinyInventoryBucketDefinition', bucket))?.itemCount : undefined
      const total = reported || (gear ? GEAR_BUCKET_SIZE : undefined)
      const equipped = profile.characterEquipment?.data?.[characterId]?.items ?? []

      return { incoming, ...destinationSpace(carried, bucket, total, incoming.item.location === 'vault', equipped) }
    }),
  )

  let occupied = vaultCount(profile)

  const maximum = rows.some((r) => r.full || r.incoming.item.location === 'inventory')
    ? (await client.definition('DestinyInventoryBucketDefinition', vaultBucket))?.itemCount
    : undefined

  const owned = listOwned(profile)

  for (const { incoming, bucket, full, used, capacity } of rows.sort((a, b) => a.order - b.order)) {
    const { item, slot } = incoming
    const itemId = item.itemInstanceId
    const fromVault = item.location === 'vault'
    const automatic = op?.automaticMoves?.find((m) => m.forItemId === itemId)
    const approved = automatic ?? op?.vaultMoves?.find((m) => m.forItemId === itemId)
    const problem = (reason: string, suggestion?: VaultMove) => ({ steps, problem: { itemId, reason, suggestion } })

    if (op?.writes[`transfer:${itemId}`] || (!fromVault && op?.writes[`vault:${itemId}`]))
      return { steps, waiting: `Confirming transfer of ${incoming.definition.displayProperties?.name ?? itemId}.` }

    if (approved && op?.writes[`vault:${approved.itemId}`]) {
      const actual = owned.get(approved.itemId)

      if (!actual || (actual.location === 'inventory' && actual.characterId === characterId))
        return { steps, waiting: `Checking whether ${approved.name} reached the vault. No repeat transfer.` }
      if (actual.location !== 'vault') return problem(`${approved.name} changed location. Preview again.`)
    }

    let move: VaultMove | undefined

    if (!capacity) return problem('Cannot confirm space for the selected item. Check inventory capacity.')

    if (full) {
      if (used !== capacity || !gearSlots[bucket] || slot === 'subclass')
        return problem(`Check the ${slot} inventory capacity and preview again.`)

      if (approved && !planning) {
        const actual = owned.get(approved.itemId)

        if (
          !actual ||
          (automatic && !op?.makeRoom) ||
          actual.location !== 'inventory' ||
          actual.characterId !== characterId ||
          op?.protectedIds?.includes(approved.itemId) ||
          op?.futureIds?.includes(approved.itemId) ||
          actual.itemHash !== approved.itemHash ||
          actual.bucketHash !== bucket ||
          selectedIds.has(approved.itemId) ||
          !!((actual.state ?? 0) & 1) !== approved.locked ||
          (actual.transferStatus ?? 0) & TRANSFER_BLOCKED ||
          op?.writes[`vault:${approved.itemId}`]
        )
          return problem(`${approved.name} is no longer available for the approved vault move. Preview again.`)
        move = approved
      } else {
        const preferences = planning ?? { keep: new Set(op?.protectedIds), future: new Set(op?.futureIds), displaced: new Set<string>() }
        const covered = op?.makeRoom === true

        move = await candidate(client, profile, characterId, bucket, incoming, selectedIds, preferences)
        if (!move) return problem(`No eligible carried ${slot} item can be vaulted. Free one space or revise protected items.`)
        if (!planning && !covered && op?.batchId) proposed.push(move)
        else if (!planning && !covered) return problem(`Move ${move.name} to the vault to make room for ${move.incoming}?`, move)
      }
    }

    const { peak, after } = vaultSpace(occupied, !!move, fromVault)

    if (move && !maximum) return problem(`Could not verify vault capacity. Refresh before moving ${move.name}.`, move)
    if (maximum && peak > maximum)
      return problem(
        `Free ${peak - maximum} more vault space(s) before the ${slot} transfer. ${
          fromVault ? 'A swap needs temporary space.' : 'Cross-character transfers pass through the vault.'
        }`,
        move,
      )
    occupied = after
    steps.push({ item, move })
  }

  // Only offer a change once all incoming items, including intermediate
  // vault hops, fit. A partial suggestion cannot authorize a transfer.
  if (proposed.length)
    return {
      steps: [],
      proposed,
      problem: {
        itemId: proposed[0].forItemId,
        reason: `The ${proposed.map((m) => m.slot).join(' and ')} inventory needs more room.`,
      },
    }
  return { steps }
}
