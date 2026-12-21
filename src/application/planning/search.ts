import { ClassType, ItemType, TRANSFER_BLOCKED, TransferStatus } from '../../domain/enums.ts'
import { isSpare } from '../../domain/equipment/limits.ts'
import { armorStats } from '../../domain/inventory/stats.ts'
import { catalogDefinition, catalogOmits, catalogPlug, catalogVersion } from '../../domain/inventory/catalog.ts'
import { ownedPlugs, savedSlots, wishlistMatch } from '../../domain/loot/rolls.ts'
import type { BungieClient, Definition } from '../../domain/game.ts'
import {
  type GearProfile,
  artifactBucket,
  gearSummary,
  itemDefinition,
  listOwned,
  requireCharacter,
} from '../../domain/inventory/inventory.ts'
import { fold } from '../../shared/text.ts'
import { fingerprint as fingerprintOf } from '../../shared/runtime.ts'

const MAX_PERK_NAME_LOOKUPS = 64
const MAX_NEW_DEFINITIONS = 16
// The first filters must match exactly. Later ones match part of the text.
const EXACT_FILTERS = 4
const CURSOR_PARTS = 2
const kinds: Record<number, string> = { [ItemType.Armor]: 'armor', [ItemType.Weapon]: 'weapon', [ItemType.Subclass]: 'subclass' }

export type Query = {
  perk?: string
  locked?: boolean
  inLoadout?: boolean
  duplicatesOnly?: boolean
  wishlistOnly?: boolean
  minStats?: Record<string, number>
  characterId?: string
  kind?: string
  name?: string
  slot?: string
  rarity?: string
  element?: string
  ammo?: string
  type?: string
  location?: string
  minPower?: number
  itemHashes?: number[]
}
// Unlike the shared normalize, absent text stays absent, so a missing field never equals an empty filter.
const normalize = (s?: string) => fold(s)?.trim()

export const inventory = async (client: BungieClient, profile: GearProfile, q: Query) => {
  const target = q.characterId ? requireCharacter(profile, q.characterId) : undefined
  const characters = Object.keys(profile.characters?.data ?? {})

  const missing = characters.flatMap((id) => [
    ...(!profile.characterInventories?.data?.[id] ? [`inventory:${id}`] : []),
    ...(!profile.characterEquipment?.data?.[id] ? [`equipped:${id}`] : []),
  ])

  if (!characters.length) missing.push('characters')
  if (!profile.profileInventory?.data) missing.push('vault')

  // Do not weaken listOwned's required-component checks on write paths.
  const owned = listOwned({
    ...profile,
    profileInventory: { data: profile.profileInventory?.data ?? { items: [] } },
    characterEquipment: { data: profile.characterEquipment?.data ?? {} },
    characterInventories: { data: profile.characterInventories?.data ?? {} },
  })

  const version = await client.catalogVersion()
  const wanted = new Set(q.itemHashes)
  const defs = new Map<number, Definition>()
  const unresolved = new Set<number>()
  const uncertain = new Set<number>()
  const instances = profile.itemComponents?.instances?.data
  const saved = q.inLoadout == null ? undefined : savedSlots(profile)
  const copies = new Map<number, number>()

  if (q.duplicatesOnly) for (const item of owned.values()) copies.set(item.itemHash, (copies.get(item.itemHash) ?? 0) + 1)
  const plugNames = new Map<number, string>()

  if (q.perk && !version) {
    const hashes = new Set([...owned.keys()].flatMap((id) => ownedPlugs(profile, id).plugs.map((p) => p.hash)))

    await Promise.all(
      [...hashes].slice(0, MAX_PERK_NAME_LOOKUPS).map(async (h) => {
        const name = (await client.definition(itemDefinition, h))?.displayProperties?.name

        if (name) plugNames.set(h, name)
      }),
    )
  }

  const candidates = [...owned.values()].filter(
    (i) => (!wanted.size || wanted.has(i.itemHash)) && (!q.location || q.location === i.location),
  )

  const artifacts = new Set(candidates.filter((i) => i.bucketHash === artifactBucket).map((i) => i.itemHash))
  const lookup: number[] = []

  for (const hash of new Set(candidates.map((i) => i.itemHash))) {
    const row = version && catalogDefinition(hash)

    if (row) defs.set(hash, row)
    else if (!version || !catalogOmits(hash) || artifacts.has(hash)) lookup.push(hash)
  }

  // A new release may contain definitions that are not in the bundled snapshot yet.
  const limit = version ? MAX_NEW_DEFINITIONS : lookup.length

  await Promise.all(
    lookup.slice(0, limit).map(async (hash) => {
      const def = await client.definition(itemDefinition, hash)

      if (def) defs.set(hash, def)
      else unresolved.add(hash)
    }),
  )
  for (const hash of lookup.slice(limit)) unresolved.add(hash)
  const spares = new Map<string, string>()

  if (target) {
    const needed = new Set(
      candidates.filter((i) => i.location === 'equipped' && i.characterId !== q.characterId).map((i) => `${i.characterId}/${i.bucketHash}`),
    )

    for (const i of owned.values()) {
      if (!needed.size || (i.location !== 'inventory' && i.location !== 'vault')) continue
      const def = defs.get(i.itemHash) ?? (version ? catalogDefinition(i.itemHash) : undefined)

      if (!def || (i.location === 'vault' && ((i.transferStatus ?? 0) & TRANSFER_BLOCKED || def.nonTransferrable))) continue

      for (const owner of i.characterId ? [i.characterId] : characters) {
        const key = `${owner}/${def.inventory?.bucketTypeHash ?? i.bucketHash}`

        if (
          needed.has(key) &&
          isSpare(def, profile.characters!.data![owner]?.classType) &&
          (!spares.has(key) || i.location === 'inventory')
        )
          spares.set(key, i.location)
      }
    }
  }

  const rows = candidates
    .flatMap((i) => {
      const def = defs.get(i.itemHash)
      const kind = def?.inventory?.bucketTypeHash === artifactBucket ? 'artifact' : kinds[def?.itemType ?? 0]

      if (!def || !kind || (q.kind && kind !== q.kind)) return []
      if (target && def.classType !== undefined && def.classType < ClassType.Unknown && target.classType !== def.classType) return []
      const summary = gearSummary(i, def, instances?.[i.itemInstanceId])

      if (q.duplicatesOnly && (copies.get(i.itemHash) ?? 0) <= 1) return []

      if (q.locked != null && i.state == null) {
        uncertain.add(i.itemHash)
        return []
      }

      if (q.locked != null && q.locked !== summary.locked) return []

      if (saved && !saved.complete && !saved.uses.has(i.itemInstanceId)) {
        uncertain.add(i.itemHash)
        return []
      }

      if (saved && saved.uses.has(i.itemInstanceId) !== q.inLoadout) return []

      if (q.minStats) {
        if (kind !== 'armor') return []
        const named = armorStats(profile, i.itemInstanceId, !version)

        for (const [name, min] of Object.entries(q.minStats)) {
          if (named[name] == null) {
            uncertain.add(i.itemHash)
            return []
          }

          if (named[name] < min) return []
        }

        summary.stats = named
      }

      const checks = [
        [q.slot, summary.slot],
        [q.element, summary.damage],
        [q.ammo, summary.ammo],
        [q.rarity, summary.rarity],
        [q.type, summary.type],
        [q.name, summary.name],
      ]

      if ((q.element || q.ammo) && kind !== 'weapon') return []
      if (
        checks.some(
          ([filter, value], index) =>
            filter &&
            value &&
            (index < EXACT_FILTERS ? normalize(value) !== normalize(filter) : !normalize(value)?.includes(normalize(filter)!)),
        )
      )
        return []
      if (q.minPower && summary.power !== undefined && summary.power < q.minPower) return []

      if (checks.some(([filter, value]) => filter && !value) || (q.minPower && summary.power === undefined)) {
        uncertain.add(i.itemHash)
        return []
      }

      let matchedPerks: string[] | undefined

      if (q.perk || q.wishlistOnly) {
        if (kind !== 'weapon') return []
        const roll = ownedPlugs(profile, i.itemInstanceId)
        const names = roll.plugs.map((p) => plugNames.get(p.hash) ?? catalogPlug(p.hash)?.name)

        if (q.perk) matchedPerks = names.filter((name): name is string => !!name && normalize(name)!.includes(normalize(q.perk)!))

        if ((q.perk && !matchedPerks?.length) || (q.wishlistOnly && !wishlistMatch(i.itemHash, roll.plugs))) {
          if (!roll.hasSockets || !roll.hasAlternates || (q.perk && names.includes(undefined))) uncertain.add(i.itemHash)
          return []
        }
      }

      const other = !!q.characterId && i.characterId !== q.characterId

      const action =
        i.location === 'postmaster'
          ? 'retrieve'
          : other && i.location === 'equipped'
            ? 'replace_on_source'
            : other && (i.transferStatus ?? 0) & TransferStatus.NotTransferrable
              ? 'blocked'
              : i.location === 'vault' || other
                ? 'transfer'
                : i.location

      const automaticReplacement =
        action === 'replace_on_source' && !((i.transferStatus ?? 0) & TransferStatus.NotTransferrable) && !def.nonTransferrable
          ? spares.get(`${i.characterId}/${i.bucketHash}`)
          : undefined

      return [
        {
          ...summary,
          kind,
          automaticReplacement,
          location: i.location,
          characterId: i.characterId,
          action,
          matchedPerks,
          intrinsicHash: def.intrinsicHash || undefined,
          equipLimit: def.equippingBlock?.uniqueLabelHash || def.equippingBlock?.uniqueLabel,
        },
      ]
    })
    .sort((a, b) => a.itemHash - b.itemHash || a.itemId!.localeCompare(b.itemId!))

  const stale = !!version && version !== catalogVersion
  const complete = !missing.length && !unresolved.size && !uncertain.size && !stale

  const coverage = {
    complete,
    countMeaning: complete ? 'exact' : 'at_least',
    characters,
    vaultChecked: !!profile.profileInventory?.data,
    missingLocations: missing,
    unresolvedHashes: [...unresolved],
    unknownFilterHashes: [...uncertain],
    catalogStale: stale,
    catalogVersion: version && catalogVersion,
    liveVersion: version,
  }

  return { rows, coverage, owned }
}

export type Candidate = Awaited<ReturnType<typeof inventory>>['rows'][number]

export const searchInventory = async (
  client: BungieClient,
  profile: GearProfile,
  args: Query & { limit: number; cursor?: string },
  membershipId: string,
) => {
  const { limit, cursor, ...query } = args
  const { rows, coverage } = await inventory(client, profile, query)
  let offset = 0
  let fingerprint = ''

  if (cursor || rows.length > limit) {
    fingerprint = await fingerprintOf([membershipId, query, coverage, rows])

    if (cursor) {
      const parts = cursor.split('.')

      offset = Number(parts[1])
      if (parts.length !== CURSOR_PARTS || parts[0] !== fingerprint || !Number.isSafeInteger(offset) || offset < 0 || offset >= rows.length)
        throw new Error('Inventory, coverage or filters changed. Restart the search without a cursor.')
    }
  }

  const count = (items: Candidate[]) => ({ definitions: new Set(items.map((r) => r.itemHash)).size, copies: items.length })

  return {
    ...coverage,
    ...count(rows),
    postmaster: count(rows.filter((r) => r.location === 'postmaster')),
    items: rows.slice(offset, offset + limit),
    moreMatches: offset + limit < rows.length,
    nextCursor: offset + limit < rows.length ? `${fingerprint}.${offset + limit}` : null,
  }
}
