// What every stage of a build comparison shares: the request, a rated item and the facts read once per call.
import type { catalogPlug } from '../../domain/inventory/catalog.ts'
import type { GearProfile } from '../../domain/inventory/inventory.ts'
import type { armorPlanner } from './armor.ts'
import type { Goals } from './optimizer.ts'
import type { readiness } from './readiness.ts'
import type { Candidate, inventory } from './search.ts'
import type { SocketChange } from './sockets.ts'

export const kitSlots = ['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item']

export type Effect = NonNullable<ReturnType<typeof catalogPlug>>

export type Request = {
  design?: {
    inventory: Awaited<ReturnType<typeof inventory>>
    desired: Map<string, string[]>
    rank: (r: Candidate) => number
    perkRank: (name: string) => number
    armorPriority: string[]
    fixed: SocketChange[]
    readiness: ReturnType<typeof readiness>
    variety: boolean
    priorUses: Map<string, number>
    scoreKit: (weapons: Candidate[]) => number
    planMods: ReturnType<typeof armorPlanner>
  }
  statGoals?: Goals
  characterId: string
  subclass?: string
  goal: string
  activity?: string
  retain?: string[]
  limit: number
  equippedOnly?: boolean
  artifactMods?: boolean
  armorMods?: boolean
  excludeSaved?: boolean
  avoidExotics?: string[]
}

export type Rated = { r: Candidate; score: number; reasons: string[]; perkChanges: SocketChange[]; upgrade: boolean }

export type Kit = { set: Rated[]; score: number }

export type Scene = {
  args: Request
  aim: string
  mode?: 'pvp' | 'pve'
  explosions: boolean
  preferNew: boolean
  preferExotic: boolean
  profile: GearProfile
  rows: Candidate[]
  coverage: Awaited<ReturnType<typeof inventory>>['coverage']
  element?: string
  effect: (hash: number) => Effect | undefined
  active: Map<Candidate, Effect[]>
  on: (r: Candidate) => boolean
}

export const normal = (value?: string) => value?.toLowerCase().replaceAll('’', "'")
export const exotic = (r: Candidate) => r.rarity === 'Exotic'
export const brief = (r: Candidate) => ({
  itemId: r.itemId!,
  name: r.name,
  type: r.type,
  slot: r.slot,
  power: r.power,
  damage: r.damage,
  ammo: r.ammo,
  action: r.action,
  automaticReplacement: r.automaticReplacement,
  source: r.characterId,
})
