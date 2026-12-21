// Checks the items chosen for a build against the character: slots, class, Exotic limits and what must come off first.
import { ClassType, TransferStatus } from '../../domain/enums.ts'
import type { BungieClient } from '../../domain/game.ts'
import { catalogDefinition, catalogVersion } from '../../domain/inventory/catalog.ts'
import { type GearProfile, gearSlots, itemDefinition, listOwned, requireCharacter } from '../../domain/inventory/inventory.ts'
import { equipLimit, releaseOrder } from '../../domain/equipment/limits.ts'

export const planEquipment = async (client: BungieClient, profile: GearProfile, characterId: string, itemIds: string[]) => {
  const character = requireCharacter(profile, characterId)
  const owned = listOwned(profile)
  const bundled = (await client.catalogVersion?.()) === catalogVersion
  const gearDefinition = (hash: number) => (bundled && catalogDefinition(hash)) || client.definition(itemDefinition, hash)
  const problems: Array<{ itemId: string; reason: string }> = []

  const chosen = await Promise.all(
    [...new Set(itemIds)].map(async (id) => {
      const item = owned.get(id)

      if (!item) {
        problems.push({ itemId: id, reason: 'Not in this membership’s inventory.' })
        return
      }

      const definition = await gearDefinition(item.itemHash)
      const slot = gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash]

      if (!definition || !slot) {
        problems.push({ itemId: id, reason: 'Bungie did not identify an equippable build slot.' })
        return
      }

      if (definition.classType !== undefined && definition.classType < ClassType.Unknown && definition.classType !== character.classType) {
        problems.push({ itemId: id, reason: 'Not compatible with the selected class.' })
      }

      if (item.location === 'postmaster') problems.push({ itemId: id, reason: 'Retrieve it from the Postmaster first.' })
      const moving = item.characterId !== characterId

      if (slot === 'artifact' && moving) problems.push({ itemId: id, reason: 'Choose an artifact on the selected character.' })

      if (moving && (item.location === 'equipped' || (item.transferStatus ?? 0) & TransferStatus.NotTransferrable)) {
        problems.push({
          itemId: id,
          reason: 'This item cannot move from its current location. Unequip it on its current character if needed.',
        })
      }

      return { item, definition, slot, moving }
    }),
  )

  const selection = chosen.filter((row) => row !== undefined)
  const buildSlots = new Set<string>()

  for (const row of selection) {
    if (buildSlots.has(row.slot)) problems.push({ itemId: row.item.itemInstanceId, reason: `Multiple items target the ${row.slot} slot.` })
    buildSlots.add(row.slot)
  }

  const currentGear = await Promise.all(
    (profile.characterEquipment?.data?.[characterId]?.items ?? [])
      .filter((item) => {
        const slot = gearSlots[item.bucketHash]

        return !!slot
      })
      .map(async (item) => ({ item, definition: await gearDefinition(item.itemHash) })),
  )

  const retained = currentGear.filter((r) => !buildSlots.has(gearSlots[r.item.bucketHash]))
  const release = releaseOrder(currentGear, selection)

  for (const { item, definition } of currentGear) {
    const slot = gearSlots[item.bucketHash]

    if (!definition && selection.some((p) => equipLimit(p.definition))) {
      problems.push({ itemId: item.itemInstanceId!, reason: `Cannot verify the current ${slot} equip limit. Refresh the preview.` })
      continue
    }
  }

  const unique = new Map<string, string | undefined>()

  for (const { item, definition } of [...selection, ...retained]) {
    const label = equipLimit(definition)

    if (!label) continue

    if (unique.has(label)) {
      const bucket = definition?.inventory?.bucketTypeHash ?? item.bucketHash

      const replacement = [...owned.values()].find((i) => {
        if (
          i.location === 'equipped' ||
          i.location === 'postmaster' ||
          (i.characterId !== characterId && (i.transferStatus ?? 0) & TransferStatus.NotTransferrable)
        )
          return false
        const alt = catalogDefinition(i.itemHash)

        return (
          alt &&
          alt.inventory?.bucketTypeHash === bucket &&
          !equipLimit(alt) &&
          (alt.classType === ClassType.Unknown || alt.classType === character.classType)
        )
      })

      const suggestion = replacement
        ? ` Consider ${catalogDefinition(replacement.itemHash)?.displayProperties?.name} (${replacement.itemInstanceId}) and preview again.`
        : ' Select a compatible replacement and preview again.'

      problems.push({
        itemId: item.itemInstanceId ?? '',
        reason: `This selection conflicts with ${unique.get(label) ?? 'another item'} in the final equipped set.${suggestion}`,
      })
    }

    unique.set(label, definition?.displayProperties?.name)
  }

  const plan = selection.map(({ item, definition, slot, moving }) => ({
    itemId: item.itemInstanceId,
    name: definition.displayProperties?.name,
    slot,
    from: item.location,
    fromCharacter: item.characterId,
    needsTransfer: moving,
  }))

  return { selection, plan, problems, release }
}
