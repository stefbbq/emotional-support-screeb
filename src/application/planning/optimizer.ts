import scoring from '../../domain/scoring.json' with { type: 'json' }
import { Component } from '../../domain/components.ts'
import { fragmentIndex as fragments, modIndex as mods, setIndex as sets, statSocketIndex } from '../../domain/progression/indexes.ts'
import { readiness } from './readiness.ts'
import { energyReport } from './energy.ts'
import { armorMod } from './armor.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, gearSlots, inventoryComponents } from '../../domain/inventory/inventory.ts'
import { type Candidate, inventory } from './search.ts'
import { MAX_STAT, armorStats, stats } from '../../domain/inventory/stats.ts'
import type { SocketChange } from './sockets.ts'

export { stats }

const cost = scoring.optimizer
const DEFAULT_SET_PIECES = 2
// Bounds on the search frontier, so accounts with hundreds of armor pieces stay fast.
const MIN_WIDTH = 20
const MAX_WIDTH = 320
const STATE_BUDGET = 24_000
const FRONTIER_LIMIT = 4096

const setByHash = new Map<number, string>()

for (const [key, [, hashes]] of Object.entries(sets)) for (const hash of hashes) setByHash.set(hash, key)

const sharedSockets = Object.entries(statSocketIndex).map(([key, hashes]) => {
  const [socket, group] = key.split(':').map(Number)

  return { socket, group, hashes: new Set<number>(hashes) }
})

const slots = ['helmet', 'gauntlets', 'chest', 'legs', 'class item']

export type Goals = {
  minimum?: Record<string, number>
  prioritize?: string[]
  setName?: string
  minPieces?: number
  retain?: string[]
  exclude?: string[]
  armorMods?: boolean
  exotic?: string
}
const vector = (points: Record<string, number>) => stats.map((s) => points[s] ?? 0)
const named = (points: number[]) => Object.fromEntries(stats.map((s, i) => [s, points[i]]))

// Compare the proposed piece against the actual equipped roll for the same
// slot. Count a legacy piece as an opportunity only if the goal improves.
export const armorTradeoffs = (profile: GearProfile, characterId: string, picks: Candidate[], priorities: string[], sample = false) => {
  const worn = profile.characterEquipment?.data?.[characterId]?.items ?? []

  const describe = (id: string) =>
    energyReport(profile.itemComponents?.instances?.data?.[id]?.energy, profile.itemComponents?.sockets?.data?.[id]?.sockets, [])

  return picks.flatMap((p) => {
    const original = worn.find((i) => gearSlots[i.bucketHash] === p.slot)

    const from = original?.itemInstanceId,
      to = p.itemId

    if (!from || !to || from === to || describe(from).generation !== 'Armor 2.0') return []

    const old = armorStats(profile, from, sample),
      proposed = armorStats(profile, to, sample)

    const delta = Object.fromEntries(
      stats.filter((stat) => old[stat] !== undefined && proposed[stat] !== undefined).map((stat) => [stat, proposed[stat] - old[stat]]),
    )

    const before = describe(from).capacity,
      after = describe(to).capacity

    const capacityGain = before !== undefined && after !== undefined ? after - before : undefined

    if ((capacityGain ?? 0) <= 0 && !priorities.some((stat) => delta[stat] > 0)) return []
    const oldSet = setByHash.get(original.itemHash)

    return [
      {
        slot: p.slot,
        equipped: from,
        generation: 'Armor 2.0',
        proposed: to,
        name: p.name,
        proposedGeneration: describe(to).generation,
        capacityGain,
        displayedStatDeltaBeforeMods: delta,
        leavingSet: oldSet && oldSet !== setByHash.get(p.itemHash) ? sets[oldSet][0] : undefined,
      },
    ]
  })
}

type Pick = { row: Candidate; points: number[]; set?: string; change?: SocketChange; energyAfter?: number }
type State = { picks: Pick[]; points: number[]; exotic: boolean; penalty: number; score: number; count: number }

export const solveArmor = (
  rows: Candidate[],
  profile: GearProfile,
  args: Goals,
  fragmentHashes: number[],
  sample = false,
  characterId?: string,
) => {
  const pin = new Set(args.retain),
    omit = new Set(args.exclude)

  const armor = rows.filter(
    (r) =>
      r.kind === 'armor' &&
      slots.includes(r.slot) &&
      !omit.has(r.itemId!) &&
      (!['blocked', 'retrieve', 'replace_on_source'].includes(r.action) || !!r.automaticReplacement),
  )

  const quality = readiness(armor, profile)
  const pinned = armor.filter((r) => pin.has(r.itemId!))

  if (pinned.length !== pin.size || new Set(pinned.map((r) => r.slot)).size !== pin.size)
    return { reason: 'Retained armor must be reachable and in distinct slots.' }
  const pinnedExotics = pinned.filter((r) => r.rarity === 'Exotic')

  if (pinnedExotics.length > 1) return { reason: 'Only one exotic armor piece can be retained.' }
  const exotic = args.exotic?.toLowerCase().replaceAll('’', "'")
  const exoticSlot = exotic && armor.find((r) => r.rarity === 'Exotic' && r.name?.toLowerCase().replaceAll('’', "'") === exotic)?.slot

  if (exotic && !exoticSlot) return { reason: 'Requested exotic armor is unavailable.' }
  const desiredSet = args.setName?.toLowerCase()
  const need = desiredSet ? (args.minPieces ?? DEFAULT_SET_PIECES) : 0

  if (args.minPieces && !desiredSet) return { reason: 'A set name is required for a set piece target.' }
  const targets = vector(args.minimum ?? {})
  const priority = [...new Set(args.prioritize?.length ? args.prioritize : ['Health', 'Grenade'])]
  const weights = stats.map((s) => (priority.includes(s) ? cost.priorityBase ** (priority.length - priority.indexOf(s)) : cost.otherStat))
  const bonuses: Record<string, number> = {}
  const conditional: { hash: number; stat: string; value: number }[] = []

  for (const hash of new Set(fragmentHashes))
    for (const [stat, value, conditionalBonus] of fragments[hash] ?? []) {
      if (conditionalBonus) conditional.push({ hash, stat, value })
      else bonuses[stat] = (bonuses[stat] ?? 0) + value
    }

  let excludedMissingStats = 0,
    visited = 0,
    truncated = false

  const choices = slots
    .map((slot) => {
      const fixed = pinned.find((r) => r.slot === slot)
      const variants: Pick[] = []

      for (const row of armor) {
        if (row.slot !== slot || (fixed && fixed !== row)) continue
        if (pinnedExotics.length && row.rarity === 'Exotic' && row !== pinnedExotics[0]) continue
        if (slot === exoticSlot && (row.rarity !== 'Exotic' || row.name?.toLowerCase().replaceAll('’', "'") !== exotic)) continue
        if (slot !== exoticSlot && exotic && row.rarity === 'Exotic') continue

        const itemId = row.itemId!,
          points = armorStats(profile, itemId, sample)

        if (!Object.keys(points).length) {
          excludedMissingStats++
          continue
        }

        const set = setByHash.get(row.itemHash)
        const energy = row.energy

        variants.push({ row, points: vector(points), set, energyAfter: energy?.energyUsed })
        if (args.armorMods === false || !energy || !Number.isFinite(energy.energyUsed) || !Number.isFinite(energy.energyCapacity)) continue
        const sockets = profile.itemComponents?.sockets?.data?.[itemId]?.sockets ?? []

        for (const [socketIndex, s] of sockets.entries()) {
          const current = armorMod(s.plugHash)

          if (!current || current.group !== 'general' || s.isEnabled === false || s.isVisible === false) continue
          const old = mods[current.hash]

          if (!old && current.name !== 'Empty Mod Socket') continue
          const group = sharedSockets.find((g) => g.socket === socketIndex && g.hashes.has(row.itemHash))?.group
          const local = profile.itemComponents?.reusablePlugs?.data?.[itemId]?.plugs[socketIndex] ?? []

          const unlocked = group
            ? [
                ...(profile.profilePlugSets?.data?.plugs[group] ?? []),
                ...((characterId && profile.characterPlugSets?.data?.[characterId]?.plugs[group]) || []),
              ]
            : []

          // Instance-level restrictions override shared unlocks.
          const available = new Map(local.map((p) => [p.plugItemHash, p]))

          for (const p of unlocked) if (!available.has(p.plugItemHash)) available.set(p.plugItemHash, p)

          for (const p of available.values()) {
            const plugHash = p.plugItemHash,
              mod = armorMod(plugHash),
              bonus = mods[plugHash]

            if (
              !mod ||
              !bonus ||
              mod.group !== current.group ||
              current.hash === plugHash ||
              p.canInsert !== true ||
              p.insertFailIndexes?.length
            )
              continue
            const energyAfter = energy.energyUsed - current.cost + mod.cost

            if (energyAfter < 0 || energyAfter > energy.energyCapacity) continue
            const next = { ...points }

            if (old) next[old[0]] = (next[old[0]] ?? 0) - old[1]
            next[bonus[0]] = (next[bonus[0]] ?? 0) + bonus[1]
            if (Object.values(next).some((x) => x < 0)) continue
            variants.push({ row, set, points: vector(next), energyAfter, change: { itemId, socketIndex, plugHash } })
          }
        }
      }

      return { slot, variants }
    })
    .sort((a, b) => a.variants.length - b.variants.length)

  const missing = choices.filter((c) => !c.variants.length).map((c) => c.slot)

  if (missing.length) return { reason: 'No eligible armor with reported stats for these slots.', missing, excludedMissingStats }
  let states: State[] = [{ picks: [], points: vector(bonuses), exotic: false, penalty: 0, score: 0, count: 0 }]

  for (const { variants } of choices) {
    const next: State[] = []
    // Cap the frontier, including on accounts with hundreds of armor pieces.
    const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(STATE_BUDGET / variants.length)))

    if (states.length > width) {
      truncated = true
      states.length = width
    }

    for (const state of states)
      for (const pick of variants) {
        const isExotic = pick.row.rarity === 'Exotic'

        if (state.exotic && isExotic) continue
        visited++
        const count = state.count + Number(!!desiredSet && !!pick.set && sets[pick.set][0].toLowerCase() === desiredSet)
        const points = state.points.map((v, i) => v + pick.points[i])
        const condition = quality.get(pick.row)!

        // Keep stat and set targets ahead of upgrade costs, then prefer usable pieces.
        const penalty =
          state.penalty +
          (condition.upgrade ? cost.upgrade : 0) +
          (condition.legacy ? cost.legacy : 0) +
          (pick.row.action === 'transfer' ? cost.transfer : pick.row.action === 'equipped' ? 0 : 1) +
          (pick.change ? 1 : 0)

        const score = points.reduce(
          (v, p, i) => v + Math.min(MAX_STAT, p) * weights[i] - Math.max(0, targets[i] - p) * cost.missedTarget,
          -penalty * cost.penaltyWeight - Math.max(0, need - count) * cost.missingSetPiece,
        )

        next.push({ picks: [...state.picks, pick], points, exotic: isExotic || state.exotic, penalty, score, count })

        if (next.length >= FRONTIER_LIMIT) {
          truncated = true
          next.sort((a, b) => b.score - a.score)
          next.length = width
        }
      }

    next.sort((a, b) => b.score - a.score)
    if (next.length > width) truncated = true
    states = next.slice(0, width)
  }

  const best = states[0]

  if (!best) return { reason: 'No valid one-exotic armor combination found.', truncated }
  const totals = best.points.map((x) => Math.max(0, x))
  const gaps = stats.flatMap((stat, i) => (totals[i] < targets[i] ? [{ stat, shortBy: targets[i] - totals[i] }] : []))
  const counts = new Map<string, number>()

  for (const p of best.picks) if (p.set) counts.set(p.set, (counts.get(p.set) ?? 0) + 1)

  const setBonuses = [...counts].map(([key, pieces]) => ({
    name: sets[key][0],
    pieces,
    active: sets[key][2].filter(([n]) => n <= pieces).map(([, label]) => label),
  }))

  return {
    totals: named(totals),
    gaps,
    metTargets: !gaps.length && best.count >= need,
    missingSetPieces: Math.max(0, need - best.count),
    tradeoffs: characterId
      ? armorTradeoffs(
          profile,
          characterId,
          best.picks.map((p) => p.row),
          priority,
          sample,
        )
      : [],
    priority,
    setBonuses,
    fragmentBonuses: bonuses,
    conditionalExcluded: conditional,
    excludedMissingStats,
    truncated,
    visited,
    wastedAbove200: totals.reduce((n, p) => n + Math.max(0, p - MAX_STAT), 0),
    armor: best.picks.map(({ row, change, energyAfter }) => ({
      itemId: row.itemId,
      name: row.name,
      slot: row.slot,
      action: row.action,
      energy: energyReport(
        row.energy,
        profile.itemComponents?.sockets?.data?.[row.itemId!]?.sockets,
        change ? [{ cost: armorMod(change.plugHash)!.cost, delta: energyAfter! - row.energy!.energyUsed }] : [],
      ),
      mod: change && armorMod(change.plugHash)?.name,
      energyAfter,
      capacity: row.energy?.energyCapacity,
    })),
    selection: { itemIds: best.picks.map((p) => p.row.itemId!), sockets: best.picks.flatMap((p) => p.change ?? []) },
    assumptions:
      'Current reported armor stats and energy only. No upgrades assumed. Conditional fragment effects excluded. A bounded search may miss better combinations. Preview before applying.',
  }
}

export const optimizeArmor = async (client: BungieClient, member: Membership, args: Goals & { characterId: string }) => {
  const profile = await client.profile<GearProfile>(member, [
    ...inventoryComponents,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
    Component.ItemReusablePlugs,
  ])

  const { rows, coverage } = await inventory(client, profile, { characterId: args.characterId })
  const sub = rows.find((r) => r.kind === 'subclass' && r.location === 'equipped' && r.characterId === args.characterId)
  const sockets = sub && profile.itemComponents?.sockets?.data?.[sub.itemId!]?.sockets

  const result = solveArmor(
    rows,
    profile,
    { ...args, armorMods: !coverage.catalogStale && args.armorMods !== false },
    sockets?.flatMap((s) => (s.plugHash && s.isEnabled !== false ? [s.plugHash] : [])) ?? [],
    !coverage.catalogVersion,
    args.characterId,
  )

  return {
    characterId: args.characterId,
    coverage,
    asOf: profile.responseMintedTimestamp,
    subclass: sub?.name,
    subclassSocketsAvailable: !!sockets,
    ...result,
  }
}
