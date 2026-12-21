import { TRANSFER_BLOCKED } from '../../domain/enums.ts'
import type { BungieClient, Definition } from '../../domain/game.ts'
import { equipLimit, isSpare } from '../../domain/equipment/limits.ts'
import { type GearProfile, gearSlots, itemDefinition, listOwned, requireCharacter } from '../../domain/inventory/inventory.ts'
import { catalogDefinition, catalogVersion } from '../../domain/inventory/catalog.ts'

const MAX_UNKNOWN_LOOKUPS = 12
// Prefer a replacement that is already worn, then one that is carried, then the vault.
const nearest = ['equipped', 'inventory']

export type Swap = { equippedId: string; replacementId: string; vaultSource?: string }
export type GearPlan = { itemIds: string[]; replacements: Swap[]; substitutions: Swap[] }

// Every choice is pinned to an instance before the first mutation. Never
// substitute an explicitly selected piece, even for another roll of that item.
export const completeGear = async (
  client: BungieClient,
  profile: GearProfile,
  target: string,
  requested: string[],
  inherited: string[] = [],
  exclude = new Set<string>(),
  explicit: Swap[] = [],
): Promise<GearPlan> => {
  const owned = listOwned(profile)
  const excluded = new Set([...exclude, ...requested, ...inherited, ...explicit.map((s) => s.replacementId)])
  const bundled = (await client.catalogVersion?.()) === catalogVersion
  const cache = new Map<number, Promise<Definition | undefined>>()

  const resolve = (hash: number) => {
    if (!cache.has(hash)) cache.set(hash, Promise.resolve((bundled && catalogDefinition(hash)) || client.definition(itemDefinition, hash)))
    return cache.get(hash)!
  }

  const definition = (id: string) => (owned.has(id) ? resolve(owned.get(id)!.itemHash) : undefined)
  const power = (id: string) => profile.itemComponents?.instances?.data?.[id]?.primaryStat?.value ?? 0

  const alternative = async (owner: string, bucket: number, destination: boolean) => {
    const cls = requireCharacter(profile, owner).classType

    const candidates = [...owned.values()].filter((i) => {
      if (excluded.has(i.itemInstanceId)) return false

      if (i.location === 'vault') {
        if ((i.transferStatus ?? 0) & TRANSFER_BLOCKED) return false
        const hint = catalogDefinition(i.itemHash)

        return hint ? hint.inventory?.bucketTypeHash === bucket : !bundled
      }

      return (
        i.characterId === owner && i.bucketHash === bucket && (i.location === 'inventory' || (destination && i.location === 'equipped'))
      )
    })

    const rank = (where: string) => (nearest.includes(where) ? nearest.indexOf(where) : nearest.length)

    candidates.sort(
      (a, b) =>
        rank(a.location) - rank(b.location) ||
        power(b.itemInstanceId) - power(a.itemInstanceId) ||
        a.itemInstanceId.localeCompare(b.itemInstanceId),
    )
    let unknown = MAX_UNKNOWN_LOOKUPS

    for (const item of candidates) {
      if (item.location === 'vault' && !catalogDefinition(item.itemHash) && unknown-- <= 0) continue
      const d = await resolve(item.itemHash)

      if (
        !d ||
        !isSpare(d, cls) ||
        (d.inventory?.bucketTypeHash ?? item.bucketHash) !== bucket ||
        (item.location === 'vault' && d.nonTransferrable)
      )
        continue
      excluded.add(item.itemInstanceId)
      return item.itemInstanceId
    }
  }

  const replacements = [...explicit],
    substitutions: Swap[] = []

  const selected = await Promise.all(requested.map(async (id) => ({ id, d: await definition(id), item: owned.get(id) })))
  const slots = new Set(selected.map(({ d, item }) => d?.inventory?.bucketTypeHash ?? item?.bucketHash))
  const limits = new Set(selected.map(({ d }) => equipLimit(d)).filter(Boolean))
  const itemIds = [...requested, ...inherited]

  if (limits.size) {
    const retained = inherited.length
      ? inherited.map((id) => owned.get(id))
      : [...owned.values()].filter((i) => i.characterId === target && i.location === 'equipped' && !slots.has(i.bucketHash))

    for (const row of retained) {
      if (!row || !gearSlots[row.bucketHash]) continue
      const label = equipLimit(await resolve(row.itemHash))

      if (!label || !limits.has(label)) continue
      const replacementId = await alternative(target, row.bucketHash, true)

      if (!replacementId) continue // Standard validator gives the exact conflict.
      const index = itemIds.indexOf(row.itemInstanceId)

      if (index < 0) itemIds.push(replacementId)
      else itemIds[index] = replacementId
      substitutions.push({ equippedId: row.itemInstanceId, replacementId })
    }
  }

  for (const { id, item } of selected) {
    if (!item?.characterId || item.characterId === target || item.location !== 'equipped' || replacements.some((s) => s.equippedId === id))
      continue
    const replacementId = await alternative(item.characterId, item.bucketHash, false)

    if (replacementId)
      replacements.push({
        equippedId: id,
        replacementId,
        ...(owned.get(replacementId)?.location === 'vault' && { vaultSource: item.characterId }),
      })
  }

  return { itemIds, replacements, substitutions }
}
