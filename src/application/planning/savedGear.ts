import type { GearProfile } from '../../domain/inventory/inventory.ts'

// An empty slot is valid. Missing character coverage cannot prove a copy is unused.
export const savedGear = (profile: GearProfile) => {
  const uses = new Map<string, { characterId: string; slot: number }[]>()
  const characters = Object.keys(profile.characters?.data ?? {})
  let complete = characters.length > 0

  for (const characterId of characters) {
    const slots = profile.characterLoadouts?.data?.[characterId]?.loadouts

    if (!Array.isArray(slots) || !slots.length) {
      complete = false
      continue
    }

    for (const [index, slot] of slots.entries()) {
      if (!Array.isArray(slot?.items)) {
        complete = false
        continue
      }

      for (const item of slot.items) {
        const id = item?.itemInstanceId

        if (id === '0') continue

        if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) {
          complete = false
          continue
        }

        const list = uses.get(id) ?? []

        list.push({ characterId, slot: index + 1 })
        uses.set(id, list)
      }
    }
  }

  return { complete, uses }
}
