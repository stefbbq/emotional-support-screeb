// Checks that the gear a build was approved against is still where the preview saw it.
import { type GearProfile, listOwned } from '../../domain/inventory/inventory.ts'
import { observation, started } from './equipment.ts'
import { type Journal, type Operation, persist, recentSaves } from './operations.ts'

export type Stop = [stage: string, reason: string]

export type Owned = ReturnType<typeof listOwned>

// A foreground save of the same items and style may have been sent while this queued build was stopped.
// Adopt its intent so readback verifies it and no second snapshot is sent.
export const adoptDirectSave = async (journal: Journal, slot: number, itemIds: string[]) => {
  const direct = (await recentSaves(journal))
    .filter(
      (op) => !op.batchId && !op.customization && op.selection.slot === slot && (op.submittedAt ?? 0) >= (journal.data.lastWriteAt ?? 0),
    )
    .sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0))[0]

  if (
    direct?.savedItems &&
    direct.savedItems.length === itemIds.length &&
    itemIds.every((id) => direct.savedItems!.includes(id)) &&
    direct.presets &&
    journal.data.presets &&
    direct.presets.nameHash === journal.data.presets.nameHash &&
    direct.presets.colorHash === journal.data.presets.colorHash &&
    direct.presets.iconHash === journal.data.presets.iconHash
  ) {
    // Adopt the original intent only. The normal readback verifies this queue's items, style and plugs.
    journal.data.writes.save = direct.writes.save
    Object.assign(journal.data, { savedItems: direct.savedItems, submittedAt: direct.submittedAt, beforeMint: direct.beforeMint })
    await persist(journal)
  }

  delete journal.data.reconcileDirect
}

// Compares where the destination, the equipped gear and each item are now with where the preview found them.
// Movement this plan caused is expected. Anything else stops the plan before another write.
export const drift = (
  data: Operation,
  original: Record<string, string>,
  sources: Record<string, string>,
  profile: GearProfile,
  owned: Owned,
  characterId: string,
  itemIds: string[],
): Stop | undefined => {
  const writes = data.writes

  if (original.slot !== sources.slot) return ['save', 'Destination changed since preview.']
  if (!started(data, characterId) && original.equipped !== sources.equipped)
    return ['equipment', 'Current gear changed since preview. Preview again before changing it.']

  if (data.startGear && started(data, characterId)) {
    for (const [slotName, id] of Object.entries(observation(profile, characterId).slots)) {
      if (data.startGear[slotName] !== id && !itemIds.includes(id))
        return ['equipment', `Unexpected ${slotName} equipped. Preview the new gear before continuing.`]
    }
  }

  for (const id of itemIds) {
    if (original[id] === sources[id]) continue
    const current = owned.get(id)

    if (
      (writes[`vault:${id}`] && current?.location === 'vault') ||
      (writes[`transfer:${id}`] && current?.characterId === characterId) ||
      (started(data, characterId) && current?.characterId === characterId && current.location === 'equipped') ||
      (current?.characterId &&
        original[id] === `${current.characterId}/equipped` &&
        started(data, current.characterId) &&
        current.location === 'inventory')
    )
      continue
    return ['equipment', `Item ${id} moved since preview. Check its location and preview again.`]
  }
}

// An earlier equip or vault move whose result is not visible yet. The plan waits for it and repeats nothing.
// Vault moves that have now arrived are recorded.
export const unsettled = (data: Operation, owned: Owned, characterId: string, itemIds: string[]): Stop | undefined => {
  const writes = data.writes

  if (started(data, characterId)) {
    const outstanding = itemIds.filter((id) => owned.get(id)?.location !== 'equipped')

    if (outstanding.length && writes[`equip:${characterId}`])
      return ['equipment', 'Earlier equip has no item results. Checking equipment without repeating it.']

    for (const id of outstanding) {
      const last = data.equips
        ?.filter((a) => a.characterId === characterId)
        .flatMap((a) => a.items)
        .findLast((i) => i.itemId === id)

      if (last && (last.code === 1 || last.code === undefined))
        return [
          'equipment',
          `${
            (last.name ?? id) + (last.code === 1 ? ' accepted.' : ' delivery uncertain.')
          } Verifying equipment without repeating the write.`,
        ]
    }
  }

  for (const move of [...(data.vaultMoves ?? []), ...(data.automaticMoves ?? [])]) {
    if (!writes[`vault:${move.itemId}`] || data.vaulted?.includes(move.itemId)) continue
    if (owned.get(move.itemId)?.location !== 'vault') return ['transfer', `Checking whether ${move.name} reached the vault.`]
    ;(data.vaulted ??= []).push(move.itemId)
  }
}
