import scoring from '../scoring.json' with { type: 'json' }
import library from './library.json' with { type: 'json' }
import { normalize } from '../../shared/text.ts'
import { classes } from '../inventory/inventory.ts'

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

const weaponAliases: Record<string, string> = {
  sniper: 'sniper rifle',
  smg: 'submachine gun',
  scout: 'scout rifle',
  pulse: 'pulse rifle',
  auto: 'auto rifle',
  fusion: 'fusion rifle',
  linear: 'linear fusion rifle',
  rocket: 'rocket launcher',
  bow: 'combat bow',
}

// Match whole types, never substrings (e.g. Fusion Rifle and Linear Fusion Rifle).
const weaponType = (value?: string) => {
  const type = normalize(value).replace(/s$/, '')

  return Object.hasOwn(weaponAliases, type) ? weaponAliases[type] : type
}

export const excludedWeapon = (avoid: string[]) => {
  const names = new Set(avoid.map(normalize).filter(Boolean))
  const types = new Set([...names].map(weaponType).filter(Boolean))

  return (item: { name?: string; itemId?: string; type?: string }) =>
    names.has(normalize(item.name)) || names.has(item.itemId ?? '') || types.has(weaponType(item.type))
}

const { role: fit, reuse } = scoring
const BEAM_WIDTH = 24

export const strategies = (cls: number, element: string) => {
  return library.rows.filter((r) => r.className === classes[cls] && r.element === element)
}

export const roleFit = (strategy: Strategy, aim: string, pvp: boolean) => {
  const role = strategy.role

  if (pvp) return role === 'pvp' ? fit.pvp : 0
  if (role === 'pvp') return fit.pvpInPve
  const wantsDamage = /boss|raid|dps|damage|burst/i.test(aim)
  const solo = /solo|alone/i.test(aim)

  if (role === 'support' && solo) return fit.supportSolo
  if (role === 'support' && /support|heal allies/i.test(aim)) return fit.supportAsked
  if (role === 'support' && /well of radiance|teammate heals/i.test(aim)) return fit.supportTeamOnly
  if (wantsDamage && /boss|burst/.test(role)) return fit.damage
  if (role === 'survival' && (solo || /surviv|grandmaster|nightfall|safe/i.test(aim))) return fit.survival
  if (role === 'control' && /control|grandmaster|champion|crowd/i.test(aim)) return fit.control
  if (role === 'clear' && /explos|clear|fun|ability/i.test(aim)) return fit.clear
  return aim.toLowerCase().includes(role) ? fit.named : fit.other
}

type Model = string | number
export const weaponModel = (r: { name?: string; itemHash: number }) => normalize(r.name) || String(r.itemHash)
const reuseCost = (uses: number) => (uses ? Math.min(reuse.cap, reuse.first + reuse.perExtraUse * (uses - 1)) : 0)

// Preserve a high-fit baseline, then vary individual slots even when the first
// several dozen trios differ only in the other two. Model identity is only for
// scoring. Each retained trio still carries the original item instances.
export const diverseTrios = <T extends { score: number; models: string[] }>(trios: T[], prior: Map<string, number>, limit: number) => {
  if (!trios.length) return []
  const best = trios.reduce((a, b) => (a.score >= b.score ? a : b))
  const pool = trios.filter((t) => t.score >= best.score - reuse.trioWindow)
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
export const coordinate = <T extends Ranked>(lists: T[][], variety: boolean) => {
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
            (loop && path.loops.has(loop) ? reuse.repeatedLoop : 0) +
            (variety ? o.models.reduce<number>((s, h) => s + reuseCost(path.used.get(h) ?? 0), 0) : 0)

          const used = new Map(path.used)

          for (const h of o.models) used.set(h, (used.get(h) ?? 0) + 1)
          return {
            chosen: [...path.chosen, o],
            used,
            loops: loop ? new Set([...path.loops, loop]) : path.loops,
            score: path.score + o.score - penalty - o.transfers * reuse.perTransfer - o.changes * reuse.perChange,
          }
        }),
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, BEAM_WIDTH)
  }

  return beam[0].chosen
}
