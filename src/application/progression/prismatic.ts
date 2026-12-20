import type { BungieClient } from '../../domain/game.ts'
import { type Character, type GearProfile, type Plug, itemDefinition } from '../../domain/inventory/inventory.ts'

// Reward order follows Destiny's classType (Titan, Hunter, Warlock).
const subclasses = [1616346845, 4282591831, 3893112950]
const adventures = [
  {
    adventure: 'The Hollow, Part I',
    kind: 'aspect',
    rewards: [
      [1262901520, 'Consecration'],
      [2835214903, 'Gunpowder Gamble'],
      [790664812, 'Lightning Surge'],
    ],
  },
  {
    adventure: 'Home, Part I',
    kind: 'aspect',
    rewards: [
      [1262901525, "Drengr's Lash"],
      [2835214897, 'Threaded Specter'],
      [790664810, "Weaver's Call"],
    ],
  },
  {
    adventure: 'The Hollow, Part II',
    kind: 'super',
    rewards: [
      [2529942647, 'Hammer of Sol'],
      [2370269389, 'Shadowshot: Deadfall'],
      [1869939007, 'Stormtrance'],
    ],
  },
  {
    adventure: 'Home, Part II',
    kind: 'super',
    rewards: [
      [2529942645, 'Glacial Quake'],
      [2370269384, 'Silkstrike'],
      [1869939001, 'Needlestorm'],
    ],
  },
  {
    adventure: 'Queens, Part I',
    kind: 'grenade',
    rewards: [
      [3923577992, 'Suppressor Grenade'],
      [886607940, 'Magnetic Grenade'],
      [3040080535, 'Healing Grenade'],
    ],
  },
  {
    adventure: 'Queens, Part II',
    kind: 'melee',
    rewards: [
      [1980796561, 'Shiver Strike'],
      [2657901002, 'Threaded Spike'],
      [3644045871, 'Arcane Needle'],
    ],
  },
] as const

async function unlockStatus(client: BungieClient, plug?: Plug) {
  if (plug?.canInsert === true) return 'unlocked'
  if (plug?.canInsert !== false || !plug.insertFailIndexes?.length) return 'unknown'
  // A socket can be blocked by the current build. Only an explicit unlock rule counts.
  const rules = (await client.definition(itemDefinition, plug.plugItemHash))?.plug?.insertionRules
  return plug.insertFailIndexes.some((i) => /not yet unlocked/i.test(rules?.[i]?.failureMessage ?? '')) ? 'locked' : 'unknown'
}

export async function prismaticProgress(client: BungieClient, profile: GearProfile, character: Character, aspectsOnly: boolean) {
  const { characterId, classType } = character
  const equipped = profile.characterEquipment?.data?.[characterId]?.items
  const inventory = profile.characterInventories?.data?.[characterId]?.items
  const subclass = [...(equipped ?? []), ...(inventory ?? [])].find((item) => item.itemHash === subclasses[classType])
  if (!subclass) return { status: equipped && inventory ? 'subclass_missing' : 'unavailable', rewards: [] }
  const installed = subclass.itemInstanceId && profile.itemComponents?.sockets?.data?.[subclass.itemInstanceId]
  const active = new Set(installed ? installed.sockets.map((socket) => socket.plugHash) : [])
  const selected = adventures.filter((a) => !aspectsOnly || a.kind === 'aspect')
  const wanted = new Set<number>(selected.map((a) => a.rewards[classType][0]))
  const choices = new Map<number, Plug>()
  for (const sets of [profile.profilePlugSets?.data, profile.characterPlugSets?.data?.[characterId]]) {
    for (const group of Object.values(sets?.plugs ?? {})) {
      for (const plug of group) if (wanted.has(plug.plugItemHash)) choices.set(plug.plugItemHash, plug)
    }
  }
  const rewards = await Promise.all(
    selected.map(async ({ adventure, kind, rewards }) => {
      const [hash, name] = rewards[classType]
      const status = active.has(hash) ? 'unlocked' : await unlockStatus(client, choices.get(hash))
      return { adventure, kind, name, status }
    }),
  )
  return {
    status: rewards.some((r) => r.status === 'unknown') ? 'partial' : 'checked',
    location: 'The Pale Heart → The Lost City → orange Adventure flags near Ghost',
    prerequisite:
      'Check for the Prismatic reward on the flag. If unavailable, progress The Final Shape and Destined Heroes, including Lost in the Light and Found in the Dark.',
    rewards,
  }
}
