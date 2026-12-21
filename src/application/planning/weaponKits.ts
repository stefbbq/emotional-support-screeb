// Picks the weapon trios worth pairing with armor.
import scoring from '../../domain/scoring.json' with { type: 'json' }
import { diverseTrios, weaponModel } from '../../domain/builds/ranking.ts'
import { WEAPON_SLOTS, exotic } from '../../domain/inventory/inventory.ts'
import { type Kit, type Rated, type Request, kitSlots } from './buildCandidates.ts'

// How many weapons per ammo group, and how many trios and kits, the search keeps.
const SHORTLIST_PER_GROUP = 3
const TOP_TRIOS = 12
const VARIED_TRIOS = 8
const VARIED_KITS = 5

export const weaponKits = (ranked: Rated[], args: Request, preferExotic: boolean): Kit[] => {
  const weapons = kitSlots.slice(0, WEAPON_SLOTS).map((slot) => ranked.filter((x) => x.r.slot === slot))

  // Compare complete ammo combinations, keeping a non-exotic fallback for every slot.
  const shortlist = weapons.map((list) => {
    const seen = new Set<string>()
    const categories = new Map<string, typeof list>()

    for (const x of list) {
      const key = `${x.r.ammo}/${exotic(x.r)}`
      const model = `${key}/${weaponModel(x.r)}`

      if (seen.has(model)) continue
      seen.add(model)
      const group = categories.get(key) ?? []

      group.push(x)
      categories.set(key, group)
    }

    const d = args.design

    return [...categories.values()].flatMap((group) => {
      if (!d?.variety) return group.slice(0, d ? SHORTLIST_PER_GROUP : 1)
      const adjusted = (x: (typeof group)[number]) => x.score - scoring.reuse.priorUse * (d.priorUses.get(weaponModel(x.r)) ?? 0)

      return [
        ...group.slice(0, SHORTLIST_PER_GROUP),
        ...group
          .slice(SHORTLIST_PER_GROUP)
          .sort((a, b) => adjusted(b) - adjusted(a))
          .slice(0, SHORTLIST_PER_GROUP),
      ]
    })
  })

  const trios: { set: typeof ranked; score: number; models: string[] }[] = []

  let best: typeof ranked = [],
    bestScore = -Infinity

  const visit = (i: number, set: typeof ranked) => {
    if (i === WEAPON_SLOTS) {
      const ammo = new Set(set.map((x) => x.r.ammo))

      const n =
        set.reduce((sum, x) => sum + x.score, 0) +
        (ammo.has('Primary') && ammo.has('Special') ? scoring.kit.ammoMix : 0) +
        (preferExotic && set.some((x) => exotic(x.r)) ? scoring.kit.preferredExotic : 0)

      if (args.design) trios.push({ set, score: n, models: set.map((x) => weaponModel(x.r)) })

      if (n > bestScore) {
        best = set
        bestScore = n
      }

      return
    }

    if (!shortlist[i].length) return visit(i + 1, set)

    for (const x of shortlist[i]) {
      if (exotic(x.r) && set.some((y) => exotic(y.r))) continue
      visit(i + 1, [...set, x])
    }
  }

  visit(0, [])
  let kits = [{ set: best, score: bestScore }]

  if (args.design && trios.length) {
    const d = args.design
    const top = trios.sort((a, b) => b.score - a.score).slice(0, TOP_TRIOS)
    const pool = d.variety ? [...new Set([...top, ...diverseTrios(trios, d.priorUses, VARIED_TRIOS)])] : top
    const scored = pool.map((t) => ({ ...t, score: t.score + d.scoreKit(t.set.map((x) => x.r)) }))

    kits = diverseTrios(scored, d.priorUses, d.variety ? VARIED_KITS : 1)
  }

  return kits
}
