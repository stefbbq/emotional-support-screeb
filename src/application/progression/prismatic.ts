import type { BungieClient } from '../../domain/game.ts'
import prismatic from '../../domain/progression/prismatic.json' with { type: 'json' }
import { type Character, type GearProfile, type Plug, itemDefinition } from '../../domain/inventory/inventory.ts'

// Subclasses and each adventure's rewards are listed in classType order (Titan, Hunter, Warlock).
const { subclasses, adventures } = prismatic

const unlockStatus = async (client: BungieClient, plug?: Plug) => {
  if (plug?.canInsert === true) return 'unlocked'
  if (plug?.canInsert !== false || !plug.insertFailIndexes?.length) return 'unknown'
  // A socket can be blocked by the current build. Only an explicit unlock rule counts.
  const rules = (await client.definition(itemDefinition, plug.plugItemHash))?.plug?.insertionRules

  return plug.insertFailIndexes.some((i) => /not yet unlocked/i.test(rules?.[i]?.failureMessage ?? '')) ? 'locked' : 'unknown'
}

export const prismaticProgress = async (client: BungieClient, profile: GearProfile, character: Character, aspectsOnly: boolean) => {
  const { characterId, classType } = character
  const equipped = profile.characterEquipment?.data?.[characterId]?.items
  const inventory = profile.characterInventories?.data?.[characterId]?.items
  const subclass = [...(equipped ?? []), ...(inventory ?? [])].find((item) => item.itemHash === subclasses[classType])

  if (!subclass) return { status: equipped && inventory ? 'subclass_missing' : 'unavailable', rewards: [] }
  const installed = subclass.itemInstanceId && profile.itemComponents?.sockets?.data?.[subclass.itemInstanceId]
  const active = new Set(installed ? installed.sockets.map((socket) => socket.plugHash) : [])
  const selected = adventures.filter((a) => !aspectsOnly || a.kind === 'aspect')
  const wanted = new Set<number>(selected.map((a) => a.rewards[classType].hash))
  const choices = new Map<number, Plug>()

  for (const sets of [profile.profilePlugSets?.data, profile.characterPlugSets?.data?.[characterId]]) {
    for (const group of Object.values(sets?.plugs ?? {})) {
      for (const plug of group) if (wanted.has(plug.plugItemHash)) choices.set(plug.plugItemHash, plug)
    }
  }

  const rewards = await Promise.all(
    selected.map(async ({ adventure, kind, rewards }) => {
      const { hash, name } = rewards[classType]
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
