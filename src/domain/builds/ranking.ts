import library from './library.json' with { type: 'json' }
export type Strategy = (typeof library.rows)[number]
export type Preferences = {
  explosivePve?: boolean
  exoticWeapons?: boolean
  variety?: boolean
  grid?: boolean
  prefer?: string[]
  avoid?: string[]
  pvp?: string[]
  pve?: string[]
}
export const normalize = (s?: string) => s?.replaceAll('’', "'").trim().toLowerCase() ?? ''
export function strategies(cls: number, element: string) {
  return library.rows.filter((r) => r.className === ['Titan', 'Hunter', 'Warlock'][cls] && r.element === element)
}
export function roleFit(strategy: Strategy, aim: string, pvp: boolean) {
  const role = strategy.role
  if (pvp) return role === 'pvp' ? 80 : 0
  if (role === 'pvp') return -25
  const wantsDamage = /boss|raid|dps|damage|burst/i.test(aim)
  const solo = /solo|alone/i.test(aim)
  if (role === 'support' && solo) return -20
  if (role === 'support' && /support|heal allies/i.test(aim)) return 60
  if (role === 'support' && /well of radiance|teammate heals/i.test(aim)) return -10
  if (wantsDamage && /boss|burst/.test(role)) return 50
  if (role === 'survival' && (solo || /surviv|grandmaster|nightfall|safe/i.test(aim))) return 54
  if (role === 'control' && /control|grandmaster|champion|crowd/i.test(aim)) return 42
  if (role === 'clear' && /explos|clear|fun|ability/i.test(aim)) return 38
  return aim.toLowerCase().includes(role) ? 28 : 4
}

type Model = string | number
export const weaponModel = (r: { name?: string; itemHash: number }) => normalize(r.name) || String(r.itemHash)
const reuseCost = (uses: number) => (uses ? Math.min(52, 16 + 9 * (uses - 1)) : 0)

// Preserve a high-fit baseline, then vary individual slots even when the first
// several dozen trios differ only in the other two. Model identity is only for
// scoring. Each retained trio still carries the original item instances.
export function diverseTrios<T extends { score: number; models: string[] }>(trios: T[], prior: Map<string, number>, limit: number) {
  if (!trios.length) return []
  const best = trios.reduce((a, b) => (a.score >= b.score ? a : b))
  const pool = trios.filter((t) => t.score >= best.score - 36)
  const chosen = [best]
  const uses = new Map(prior)
  while (chosen.length < limit) {
    for (const name of chosen.at(-1)!.models) uses.set(name, (uses.get(name) ?? 0) + 1)
    let winner: T | undefined,
      high = -Infinity
    for (const t of pool) {
      if (chosen.includes(t)) continue
      const score = t.score - t.models.reduce((sum, n) => sum + reuseCost(uses.get(n) ?? 0), 0)
      if (score > high) {
        winner = t
        high = score
      }
    }
    if (!winner) break
    chosen.push(winner)
  }
  return chosen
}

type Ranked = { score: number; models: Model[]; strategy?: Strategy; transfers: number; changes: number }
// Keep competing partial grids so a flexible early slot can make way for a later lock.
export function coordinate<T extends Ranked>(lists: T[][], variety: boolean) {
  let beam: { score: number; chosen: T[]; used: Map<Model, number>; loops: Set<string> }[] = [
    { score: 0, chosen: [], used: new Map(), loops: new Set() },
  ]
  for (const options of lists) {
    if (!options.length) continue
    beam = beam
      .flatMap((path) =>
        options.map((o) => {
          const loop = o.strategy?.key
          const penalty =
            (loop && path.loops.has(loop) ? 46 : 0) +
            (variety ? o.models.reduce<number>((s, h) => s + reuseCost(path.used.get(h) ?? 0), 0) : 0)
          const used = new Map(path.used)
          for (const h of o.models) used.set(h, (used.get(h) ?? 0) + 1)
          return {
            chosen: [...path.chosen, o],
            used,
            loops: loop ? new Set([...path.loops, loop]) : path.loops,
            score: path.score + o.score - penalty - o.transfers * 0.2 - o.changes * 0.03,
          }
        }),
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, 24)
  }
  return beam[0].chosen
}
