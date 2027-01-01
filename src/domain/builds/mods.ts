import scoring from '../scoring.json' with { type: 'json' }
import costs from './modCosts.json' with { type: 'json' }

export const MAX_MOD_SLOTS = 5
const CHOICES_PER_SLOT = 5

const rows: Record<number, (string | number)[]> = costs

export const armorMod = (hash?: number | null) => {
  const row = hash && rows[hash]

  if (row) return { hash: hash!, name: String(row[0]), cost: Number(row[1]), group: String(row[2]) }
}

type Mod = NonNullable<ReturnType<typeof armorMod>>
export type Slot = {
  index: number
  current: Mod
  choices: Mod[]
}
export type Change = {
  itemId: string
  socketIndex: number
  plugHash: number
  from: string
  to: string
  delta: number
}
export type Energy = { energyCapacity: number; energyUsed: number }

export const isCrucible = (goal: string) => {
  return /\b(?:p[ -]?v[ -]?p|crucible|trials|glory|iron banner|competitive|quickplay|clash|rumble)\b/i.test(goal)
}

export const preferences = (goal: string, damage?: string, heavy?: string, special?: string, pvp = isCrucible(goal)) => {
  if (pvp) {
    const elements = [...new Set([damage, special])].filter((e): e is string => !!e && e !== 'None')
    const stat = /grenade|duskfield/i.test(goal) ? 'Grenade' : /dodge|class ability/i.test(goal) ? 'Class' : 'Health'

    return [
      ...new Set([
        `${stat} Mod`,
        `Minor ${stat} Mod`,
        'Health Mod',
        'Minor Health Mod',
        ...elements.flatMap((e) => [`${e} Targeting`, `${e} Dexterity`, `Unflinching ${e} Aim`, `${e} Loader`]),
        'Recuperation',
        'Better Already',
        'Innervation',
        'Reaper',
        'Bomber',
        'Powerful Attraction',
      ]),
    ]
  }

  const melee = /melee|punch|brawler/i.test(goal)
  const defense = /heal|surviv|safe|solo|support|nightfall|grandmaster/i.test(goal)
  const damageGoal = /boss|dps|damage|raid/i.test(goal)
  const stat = defense ? 'Health' : melee ? 'Melee' : damageGoal ? 'Weapons' : /super/i.test(goal) ? 'Super' : 'Grenade'
  const surge = damageGoal && heavy ? heavy : damage

  return [
    `${stat} Mod`,
    `Minor ${stat} Mod`,
    'Health Mod',
    'Minor Health Mod',
    damage && `${damage} Siphon`,
    'Heavy Ammo Finder',
    melee ? 'Hands-On' : 'Ashes to Assets',
    'Special Ammo Finder',
    melee ? 'Heavy Handed' : 'Firepower',
    melee ? 'Focusing Strike' : 'Bolstering Detonation',
    melee ? 'Impact Induction' : 'Momentum Transfer',
    'Concussive Dampener',
    'Sniper Damage Resistance',
    'Melee Damage Resistance',
    defense && 'Recuperation',
    surge && `${surge} Weapon Surge`,
    'Recuperation',
    melee ? 'Invigoration' : 'Innervation',
    'Absolution',
    'Better Already',
    'Reaper',
    'Powerful Attraction',
    damageGoal ? 'Time Dilation' : melee ? 'Outreach' : 'Bomber',
    'Distribution',
  ].filter((s): s is string => !!s)
}

// Search a piece's standard sockets jointly. The reported energy already includes
// every untouched plug, including seasonal and artifice sockets we never modify.
export const optimizeMods = (
  itemId: string,
  slots: Slot[],
  energy: Energy,
  priority: string[],
  eligible?: (hash: number, index: number) => boolean,
) => {
  const picked = new Set<string>()

  let best: Change[] = [],
    score = -Infinity

  const changes: Change[] = []

  const choices = slots.map((s) => {
    const byName = new Map<string, Mod>()

    for (const m of s.choices) {
      if (m.group !== s.current.group || !priority.includes(m.name) || m.name === s.current.name) continue
      if (m.cost < (byName.get(m.name)?.cost ?? Infinity)) byName.set(m.name, m)
    }

    return [
      ...(eligible && !eligible(s.current.hash, s.index) ? [] : [s.current]),
      ...[...byName.values()].sort((a, b) => priority.indexOf(a.name) - priority.indexOf(b.name)).slice(0, CHOICES_PER_SLOT),
    ]
  })

  const visit = (index: number, used: number, value: number) => {
    if (index === slots.length) {
      if (used >= 0 && used <= energy.energyCapacity && value > score) {
        score = value
        best = [...changes]
      }

      return
    }

    const { current, index: socketIndex } = slots[index]

    for (const m of choices[index]) {
      const changed = m.hash !== current.hash
      const duplicate = picked.has(m.name)

      if (duplicate && changed) continue
      const rank = priority.indexOf(m.name)
      const mark = rank < 0 || duplicate ? 0 : scoring.mods.top - rank * scoring.mods.perRank
      const delta = m.cost - current.cost

      if (changed) changes.push({ itemId, socketIndex, plugHash: m.hash, from: current.name, to: m.name, delta })
      picked.add(m.name)
      visit(index + 1, used + delta, value + mark - (changed ? 1 : 0))
      if (!duplicate) picked.delete(m.name)
      if (changed) changes.pop()
    }
  }

  if (slots.length <= MAX_MOD_SLOTS) visit(0, energy.energyUsed, 0)
  return best.sort((a, b) => a.delta - b.delta)
}
