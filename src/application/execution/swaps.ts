import { TransferStatus } from '../../domain/enums.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, gearSlots, listOwned } from '../../domain/inventory/inventory.ts'
import { GEAR_BUCKET_SIZE, destinationSpace } from '../../domain/equipment/capacity.ts'
import type { Swap } from '../planning/replacements.ts'
import { equipBuild } from './equip.ts'
import type { Journal } from './operations.ts'
import { started } from './equipment.ts'

export type SourceChange = Swap & { characterId: string; name?: string }

export const simulateSwaps = async (
  client: BungieClient,
  member: Membership,
  profile: GearProfile,
  target: string,
  ids: string[],
  swaps: Swap[],
  journal: Journal,
) => {
  const changes: SourceChange[] = []
  const owned = listOwned(profile)

  for (const { equippedId, replacementId, vaultSource } of swaps) {
    const from = owned.get(equippedId),
      to = owned.get(replacementId)

    const source = vaultSource ?? to?.characterId

    if (source && from && to && vaultSource && to.location === 'vault') {
      const carried = profile.characterInventories?.data?.[source]?.items
      const equipped = profile.characterEquipment?.data?.[source]?.items
      const vault = profile.profileInventory?.data?.items
      const index = vault?.findIndex((i) => i.itemInstanceId === replacementId) ?? -1

      if (!carried || !equipped || !vault || index < 0 || from.characterId !== source || from.location !== 'equipped')
        return { error: 'The source inventory changed. Check the replacement again.' }
      const total = (await client.definition('DestinyInventoryBucketDefinition', from.bucketHash))?.itemCount || GEAR_BUCKET_SIZE

      if (destinationSpace(carried, from.bucketHash, total, true, equipped).full)
        return { error: 'No compatible Legendary carried and no space for a vault replacement on the source character.' }
      const plan = await equipBuild(client, member, source, [replacementId], true, profile)

      if (!plan.ready || plan.plan[0].slot !== gearSlots[from.bucketHash] || plan.vaultMoves?.length)
        return { error: 'The vault replacement is no longer available for this slot.' }
      const [moved] = vault.splice(index, 1)

      carried.push({ ...moved, bucketHash: from.bucketHash })
      Object.assign(to, { location: 'inventory', characterId: source, bucketHash: from.bucketHash })
    } else if (vaultSource && (to?.characterId !== source || !journal.data.writes[`transfer:${replacementId}`])) {
      return { error: 'The vault replacement moved since preview.' }
    }

    if (!from || !to || !source || source === target || !ids.includes(equippedId) || ids.includes(replacementId))
      return { error: 'Select a replacement carried by the other character.' }
    if (started(journal.data, source) && to.location === 'equipped' && (from.location !== 'equipped' || from.characterId === target))
      continue
    if (
      from.characterId !== source ||
      from.location !== 'equipped' ||
      to.location !== 'inventory' ||
      from.bucketHash !== to.bucketHash ||
      changes.some((c) => c.equippedId === equippedId || c.replacementId === replacementId)
    )
      return { error: 'Check the source slot and replacement. The source inventory has changed.' }
    const swap = await equipBuild(client, member, source, [replacementId], true, profile)

    if (!swap.ready) return { error: 'The source replacement cannot be equipped.' }
    changes.push({ characterId: source, equippedId, replacementId, vaultSource, name: swap.plan[0].name })
    const equipped = profile.characterEquipment!.data![source].items
    const carried = profile.characterInventories!.data![source].items

    const a = equipped.findIndex((i) => i.itemInstanceId === equippedId),
      b = carried.findIndex((i) => i.itemInstanceId === replacementId)

    if (a < 0 || b < 0) return { error: 'The source inventory has changed.' }
    const released = { ...equipped[a], transferStatus: (equipped[a].transferStatus ?? 0) & ~TransferStatus.Equipped }

    equipped[a] = carried[b]
    carried[b] = released
  }

  return { changes }
}

// Validate the whole destination before touching a donor. Group multiple
// replacements on one character into one journaled, per-item equip request.
export const releaseSources = async (
  client: BungieClient,
  member: Membership,
  changes: SourceChange[],
  journal: Journal,
  read: () => Promise<GearProfile>,
) => {
  for (const source of new Set(changes.map((c) => c.characterId))) {
    const swaps = changes.filter((c) => c.characterId === source)

    const live = await read(),
      items = listOwned(live)

    if (
      swaps.some(
        (s) =>
          items.get(s.equippedId)?.location !== 'equipped' ||
          items.get(s.equippedId)?.characterId !== source ||
          (s.vaultSource && items.get(s.replacementId)?.location === 'vault'
            ? false
            : items.get(s.replacementId)?.location !== 'inventory' || items.get(s.replacementId)?.characterId !== source),
      )
    )
      return { reason: 'Source character changed. Check the inventory again.', pending: true }

    const check = await equipBuild(
      client,
      member,
      source,
      swaps.map((s) => s.replacementId),
      true,
      live,
      journal,
    )

    if (!check.ready || check.vaultMoves?.length)
      return { pending: check.pending, reason: check.reason ?? 'The other character cannot equip the planned replacements.' }

    const applied = await equipBuild(
      client,
      member,
      source,
      swaps.map((s) => s.replacementId),
      false,
      live,
      journal,
    )

    if (!applied.complete) return { reason: applied.reason ?? applied.error ?? 'Source swap failed.', pending: applied.pending }
  }
}
