import scoring from '../../domain/scoring.json' with { type: 'json' }
import { EMPTY_PLUG_HASH } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  inventoryComponents,
  itemDefinition,
  occupied,
  requireCharacter,
  usableId,
} from '../../domain/inventory/inventory.ts'
import { inventory } from './search.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { ownedPlugs, savedSlots, wishlistMatch, wishlistSource } from '../../domain/loot/rolls.ts'
import { armorMod } from './armor.ts'
import { armorStats } from '../../domain/inventory/stats.ts'
import { requirements } from './exoticAnchors.ts'

const MAX_NAME_LOOKUPS = 14
const MAX_LISTED_PLUGS = 12
const EXCEPTIONAL_MATCHES = 4
// Two saved loadouts sharing this many items are reported as overlapping.
const OVERLAP_ITEMS = 5

export const evaluateLoot = async (
  client: BungieClient,
  member: Membership,
  args: {
    itemId?: string
    name?: string
    mode?: string
    limit: number
    offset: number
  },
) => {
  const profile = await client.profile<GearProfile>(member, [
    ...inventoryComponents,
    Component.CharacterLoadouts,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
    Component.ItemReusablePlugs,
  ])

  const { rows, coverage, owned } = await inventory(client, profile, {})
  const target = args.itemId && owned.get(args.itemId)

  if (args.itemId && !target) throw Error('Item was not found in the returned inventory.')
  if (!args.itemId && !args.name) throw Error('Specify an owned itemId or item name.')

  const candidates = rows.filter((r) =>
    target
      ? r.itemHash === target.itemHash
      : r.name?.toLowerCase().replaceAll('’', "'").includes(args.name!.toLowerCase().replaceAll('’', "'")),
  )

  const saved = savedSlots(profile)
  const counts = new Map<number, number>()
  const highest = new Map<number, number>()

  const inspected = candidates
    .map((r) => {
      counts.set(r.itemHash, (counts.get(r.itemHash) ?? 0) + 1)
      highest.set(r.itemHash, Math.max(highest.get(r.itemHash) ?? 0, r.power ?? 0))
      const id = r.itemId!
      const roll = ownedPlugs(profile, id)
      const match = r.kind === 'weapon' ? wishlistMatch(r.itemHash, roll.plugs, args.mode) : undefined
      const slots = saved.uses.get(id) ?? []

      const protections = [
        r.locked && 'Locked',
        slots.length && 'Saved loadout',
        r.location === 'equipped' && 'Equipped',
        r.rarity === 'Exotic' && 'Exotic',
      ].filter(Boolean)

      const stats = r.kind === 'armor' ? armorStats(profile, id, !coverage.catalogVersion) : undefined
      const score = (match?.score ?? 0) * scoring.wishlist.rank + (r.power ?? 0)

      return { r, id, roll, match, slots, protections, stats, score }
    })
    .sort((a, b) => Number(b.id === args.itemId) - Number(a.id === args.itemId) || b.score - a.score)

  const selected = inspected.slice(args.offset, args.offset + args.limit)
  const names = new Map<number, string>()
  const unknown = new Set(selected.flatMap((x) => x.roll.plugs.map((p) => p.hash)).filter((h) => !catalogPlug(h)))

  await Promise.all(
    [...unknown].slice(0, MAX_NAME_LOOKUPS).map(async (hash) => {
      const def = await client.definition(itemDefinition, hash)

      if (def?.displayProperties?.name) names.set(hash, def.displayProperties.name)
    }),
  )
  const describe = (hash: number) => catalogPlug(hash)?.name ?? names.get(hash) ?? String(hash)

  const items = selected.map(({ r, id, roll, match, slots, protections, stats }) => {
    const below = (highest.get(r.itemHash) ?? 0) > (r.power ?? 0)
    const reasons: string[] = protections.map(String)
    let verdict = 'Unknown'

    if (match) {
      reasons.push(`Community wishlist match for ${match.mode} with ${match.matches.length} perks.`)
      verdict = below ? 'Upgrade candidate' : match.matches.length >= EXCEPTIONAL_MATCHES ? 'Exceptional' : 'Keep'
    } else if (protections.length) verdict = 'Keep'
    else if (r.kind === 'weapon' && roll.hasSockets && owned.get(id)?.state != null && coverage.complete && saved.complete) {
      verdict = 'Situational'

      const peer = inspected.find(
        (p) =>
          p.r.itemHash === r.itemHash &&
          p.id !== id &&
          p.roll.hasAlternates &&
          roll.hasAlternates &&
          roll.plugs.length &&
          roll.plugs.every((q) => p.roll.plugs.some((o) => q.index === o.index && q.hash === o.hash)) &&
          !!p.r.power &&
          !!r.power &&
          p.r.power > r.power,
      )

      if (peer) {
        verdict = 'Redundant'
        reasons.push(`Same reported socket choices or more on higher-Power copy ${peer.id}.`)
      }
    } else if (r.kind === 'armor' && stats && Object.keys(stats).length && coverage.complete) {
      const peer = inspected.find(
        (p) =>
          p.r.itemHash === r.itemHash &&
          p.stats &&
          p.id !== id &&
          Object.entries(stats).every(([h, s]) => (p.stats![h] ?? -1) >= s) &&
          Object.entries(stats).some(([h, s]) => p.stats![h] > s),
      )

      verdict = 'Situational'
      reasons.push(
        peer
          ? `Another copy has stronger reported stats: ${peer.id}. Compare mods before deciding.`
          : 'Reported stats include installed mods. Value depends on the full armor set.',
      )
    }

    if (r.kind === 'weapon' && !match)
      reasons.push(match === undefined ? 'No wishlist coverage.' : 'No matching listed combination confirmed.')
    return {
      itemId: id,
      name: r.name,
      location: r.location,
      characterId: r.characterId,
      power: r.power,
      locked: r.locked,
      savedIn: slots,
      copies: counts.get(r.itemHash),
      verdict,
      reasons,
      active: roll.plugs
        .filter((p) => p.active)
        .map((p) => describe(p.hash))
        .slice(0, MAX_LISTED_PLUGS),
      alternatives: roll.plugs
        .filter((p) => !p.active)
        .slice(0, MAX_LISTED_PLUGS)
        .map((p) => ({ socketIndex: p.index, name: describe(p.hash) })),
      recommended: match
        ? match.matches.map((p) => ({ socketIndex: p.index, plugHash: p.hash, name: describe(p.hash), active: p.active }))
        : undefined,
      stats,
    }
  })

  return {
    coverage,
    savedCoverage: saved.complete,
    wishlistSource,
    asOf: profile.responseMintedTimestamp,
    items,
    total: candidates.length,
    nextOffset: args.offset + args.limit < candidates.length ? args.offset + args.limit : null,
    limitations:
      'Advisory only. Wishlist matches cover reported rolls, not rarity or personal value. Unlisted gear may be excellent. Never dismantle from a partial scan.',
  }
}

export const auditLoadouts = async (client: BungieClient, member: Membership, characterId: string) => {
  const profile = await client.profile<GearProfile>(member, [
    ...inventoryComponents,
    Component.CharacterLoadouts,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
    Component.ItemReusablePlugs,
  ])

  requireCharacter(profile, characterId)
  const saved = profile.characterLoadouts?.data?.[characterId]?.loadouts

  if (!saved) throw Error('Saved loadouts unavailable.')
  const { rows, coverage, owned } = await inventory(client, profile, { characterId })
  const byId = new Map(rows.map((r) => [r.itemId!, r]))
  const sets = saved.map((s) => new Set(s.items.map((i) => i.itemInstanceId).filter(usableId)))

  const slots = saved.flatMap((slot, i) => {
    if (!occupied(slot)) return []

    const issues: string[] = [],
      suggestions: string[] = [],
      unknown: string[] = []

    const abilityNames: string[] = []
    const anchors: string[] = []

    for (const item of slot.items) {
      const id = item.itemInstanceId

      if (!usableId(id)) continue

      if (id === '-1' || id === '18446744073709551615') {
        unknown.push('Unavailable saved item reference.')
        continue
      }

      const r = byId.get(id)

      if (!r) {
        ;(coverage.complete && !owned.has(id) ? issues : unknown).push(`Missing or unresolved item ${id}`)
        continue
      }

      if (r.action === 'retrieve' || r.action === 'blocked') issues.push(`${r.name} requires ${r.action}`)
      if (r.action === 'replace_on_source')
        suggestions.push(
          r.name +
            (r.automaticReplacement
              ? ' can be released automatically using a Legendary replacement.'
              : ' needs a compatible replacement on the other character.'),
        )
      if (r.kind === 'armor' && r.rarity === 'Exotic' && r.name) anchors.push(r.name)
      const hashes = item.plugItemHashes?.filter((h) => h && h !== EMPTY_PLUG_HASH) ?? []

      if (!hashes.length) unknown.push(`No saved sockets for ${r.name}`)

      if (r.kind === 'subclass')
        for (const hash of hashes) {
          const ability = catalogPlug(hash)

          if (ability) abilityNames.push(ability.name)
          if (ability && /empty.*fragment/i.test(ability.name)) suggestions.push('Unused fragment socket.')
        }

      if (r.kind === 'armor' && r.energy) {
        const cost = hashes.reduce((sum, h) => sum + (armorMod(h)?.cost ?? 0), 0)

        if (cost > r.energy.energyCapacity) issues.push(`${r.name} saved mods exceed current energy.`)
        const stats = profile.itemComponents?.stats?.data?.[id]?.stats

        const better =
          stats &&
          rows.find(
            (o) =>
              o.itemHash === r.itemHash &&
              o.itemId !== id &&
              ['vault', 'inventory', 'equipped', 'transfer'].includes(o.action) &&
              Object.entries(stats).every(
                ([h, s]) => (profile.itemComponents?.stats?.data?.[o.itemId!]?.stats[h]?.value ?? -1) >= s.value,
              ) &&
              Object.entries(stats).some(([h, s]) => (profile.itemComponents?.stats?.data?.[o.itemId!]?.stats[h]?.value ?? -1) > s.value),
          )

        if (better) suggestions.push(`Compare ${r.name} copy ${better.itemId} with higher displayed stats including mods.`)
      }
    }

    for (const name of anchors)
      if (requirements[name] && !abilityNames.some((a) => requirements[name].test(a)))
        unknown.push(`Check ability requirement for ${name} against saved subclass sockets.`)

    const overlap = sets.flatMap((other, j) => {
      const shared = [...sets[i]].filter((id) => other.has(id)).length

      return i !== j && shared >= OVERLAP_ITEMS ? [{ slot: j + 1, sharedItems: shared }] : []
    })

    return [{ slot: i + 1, issues, suggestions, unknown, overlap }]
  })

  return {
    characterId,
    coverage,
    slots,
    asOf: profile.responseMintedTimestamp,
    limitations:
      'Checks saved item references and known costs only. Shared gear may have different sockets. Runtime activation and unknown plug costs require a live preview.',
  }
}
