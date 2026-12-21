import type { BungieClient, Definition } from '../../domain/game.ts'
import { type GearProfile, type OwnedItem, gearSummary, itemDefinition } from '../../domain/inventory/inventory.ts'
import { inventory } from './search.ts'

export const describeOwned = async (client: BungieClient, profile: GearProfile, item: OwnedItem, definition?: Definition) => {
  const def = definition ?? (await client.definition(itemDefinition, item.itemHash))

  return {
    ...gearSummary(
      item,
      def,
      profile.itemComponents?.instances?.data?.[item.itemInstanceId],
      profile.itemComponents?.stats?.data?.[item.itemInstanceId],
    ),
    location: item.location,
    characterId: item.characterId,
  }
}

export const findBuildGear = async (
  client: BungieClient,
  profile: GearProfile,
  args: {
    characterId: string
    kind?: 'weapon' | 'armor' | 'subclass' | 'artifact'
    slot?: string
    name?: string
    itemHashes?: number[]
    minPower?: number
    offset: number
    limit: number
  },
) => {
  const { rows, owned, coverage } = await inventory(client, profile, args)
  const groups = new Map<number, typeof rows>()

  for (const row of rows) {
    if (row.location === 'postmaster') continue
    if (!groups.has(row.itemHash)) groups.set(row.itemHash, [])
    groups.get(row.itemHash)!.push(row)
  }

  const hashes = new Set(args.itemHashes)
  const all = [...owned.values()]
  const entries = [...groups].slice(args.offset, args.offset + args.limit)

  return {
    ...coverage,
    totalDefinitions: groups.size,
    items: entries.map(([hash, rows]) => ({
      hash,
      name: rows[0].name,
      copies: rows.map((row) => ({
        ...row,
        stats: gearSummary(owned.get(row.itemId!)!, undefined, undefined, profile.itemComponents?.stats?.data?.[row.itemId!]).stats,
        availableToEquip: !!row.automaticReplacement || !['blocked', 'replace_on_source'].includes(row.action),
      })),
    })),
    unownedHashes: coverage.missingLocations.length ? [] : [...hashes].filter((hash) => !all.some((i) => i.itemHash === hash)),
    postmasterHashes: [...hashes].filter((hash) => all.some((i) => i.itemHash === hash && i.location === 'postmaster')),
    nextOffset: args.offset + args.limit < groups.size ? args.offset + args.limit : null,
  }
}
