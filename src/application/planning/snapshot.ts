import { MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { Component } from '../../domain/components.ts'
import { type BungieClient, type Definition, type Membership, composeClient } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  artifactBucket,
  inventoryComponents,
  itemDefinition,
  listOwned,
} from '../../domain/inventory/inventory.ts'
import { elementOf } from '../../domain/loadouts/style.ts'
import { artifactPool, chooseArtifact, disabledArtifact, localArtifacts } from './artifact.ts'
import { inventory } from './search.ts'
import { catalogPlug, catalogVersion, planningDefinition } from '../../domain/inventory/catalog.ts'
import { isCrucible } from './armor.ts'
import type { Selection } from '../execution/operations.ts'

// Scoped to one player and one read. Never reuse these promises for execution.
export const snapshot = async (
  base: BungieClient,
  member: Membership,
  characterId: string,
  profile = base.profile<GearProfile>(member, [
    ...inventoryComponents,
    Component.ProfileCurrencies,
    Component.CharacterLoadouts,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
    Component.ItemReusablePlugs,
  ]),
  artifacts = true,
) => {
  const data = await profile
  const definitions = new Map<string, Promise<Definition | undefined>>()
  const items = new Map<string, Promise<ItemDetails>>()
  const version = await base.catalogVersion()
  const current = version === catalogVersion

  const owned = listOwned({
    ...data,
    profileInventory: { data: data.profileInventory?.data ?? { items: [] } },
    characterInventories: { data: data.characterInventories?.data ?? {} },
    characterEquipment: { data: data.characterEquipment?.data ?? {} },
  })

  const usage = { items: 0, definitions: 0, omitted: 0 }
  // Reserve room for OAuth, storage and the profile itself, even with a cold manifest.
  // Synthetic clients have no manifest and use their own fixture definitions.
  const detailBudget = 34
  const room = () => !version || usage.items + usage.definitions < detailBudget

  const definition = async (type: string, h: number) => {
    if (current && type === itemDefinition) {
      const local = planningDefinition(h)

      if (local) return local
      const plug = catalogPlug(h)

      if (plug)
        return {
          displayProperties: { name: plug.name, description: plug.effect },
          itemTypeDisplayName: plug.type,
          plug: { plugCategoryIdentifier: plug.category },
        }
    }

    if (!room()) {
      usage.omitted++
      return
    }

    usage.definitions++
    return base.definition(type, h)
  }

  const details = async (id: string): Promise<ItemDetails> => {
    const item = owned.get(id)
    const components = data.itemComponents
    const sockets = components?.sockets?.data?.[id]
    const reusable = components?.reusablePlugs?.data?.[id]

    if (current && item && sockets?.sockets && reusable?.plugs) {
      return {
        item: { data: item },
        sockets: { data: sockets },
        reusablePlugs: { data: reusable },
        instance: { data: components?.instances?.data?.[id] },
        stats: { data: components?.stats?.data?.[id] },
      }
    }

    if (!room()) {
      usage.omitted++
      return {}
    }

    usage.items++
    return base.item<ItemDetails>(member, id, [
      Component.ItemInstances,
      Component.ItemSockets,
      Component.ItemCommonData,
      Component.ItemReusablePlugs,
    ])
  }

  const client = composeClient(base, {
    catalogVersion: async () => version,
    profile: async <T>() => data as T,
    definition: (type, h) => {
      const key = `${type}:${h}`

      if (!definitions.has(key)) definitions.set(key, definition(type, h))
      return definitions.get(key)!
    },
    item: <T>(_: Membership, id: string) => {
      if (!items.has(id)) items.set(id, details(id))
      return items.get(id)! as Promise<T>
    },
  })

  const [inventoryData, pool] = await Promise.all([
    inventory(client, data, { characterId }),
    artifacts ? artifactPool(client, member, data, characterId) : [],
  ])

  return { client, profile: data, inventoryData, pool, usage }
}

type Input = Pick<Selection, 'itemIds' | 'sockets' | 'activity' | 'artifact'>
export const skipArtifact = (b: Input) => b.artifact === 'keep' || disabledArtifact(b.activity)

export const resolveArtifacts = async <T extends Input>(
  client: BungieClient,
  member: Membership,
  profile: GearProfile,
  characterId: string,
  builds: T[],
) => {
  const local = new Set(localArtifacts(profile, characterId).map((a) => a.itemInstanceId!))
  const explicit = (b: T) => b.itemIds.some((id) => local.has(id)) || b.sockets.some((s) => local.has(s.itemId))

  if (!local.size) return builds
  if (builds.some((b) => skipArtifact(b) && explicit(b))) throw Error('Remove explicit artifact changes for Glory, Trials or keep mode.')
  if (!builds.some((b) => !skipArtifact(b) && !explicit(b))) return builds

  const {
    pool,
    inventoryData: { rows },
  } = await snapshot(client, member, characterId, Promise.resolve(profile))

  return builds.map((b) => {
    if (skipArtifact(b) || explicit(b)) return b
    const selected = rows.filter((r) => b.itemIds.includes(r.itemId!))

    const kit = [
      ...selected,
      ...rows.filter((r) => r.characterId === characterId && r.location === 'equipped' && !selected.some((s) => s.slot === r.slot)),
    ]

    const element = elementOf(kit.find((r) => r.kind === 'subclass')?.name)

    const effects = kit
      .filter((r) => r.kind !== 'artifact')
      .flatMap((r) =>
        (profile.itemComponents?.sockets?.data?.[r.itemId!]?.sockets ?? []).map((s, i) => {
          const hash = b.sockets.find((c) => c.itemId === r.itemId && c.socketIndex === i)?.plugHash ?? s.plugHash

          return hash && s.isEnabled !== false ? catalogPlug(hash)?.effect : ''
        }),
      )
      .join(' ')

    const choice = chooseArtifact(
      pool,
      element,
      kit.filter((r) => r.kind === 'weapon'),
      isCrucible(b.activity ?? ''),
      effects,
    )

    if (!choice?.score) return b
    const sockets = choice.changes.map(({ socketIndex, plugHash }) => ({ itemId: choice.itemId, socketIndex, plugHash }))

    if (b.sockets.length + sockets.length > MAX_SOCKET_CHANGES) throw Error('Too many sockets including automatic artifact perks.')
    return { ...b, itemIds: [...b.itemIds, choice.itemId], sockets: [...b.sockets, ...sockets] }
  })
}

export const currentArtifact = (profile: GearProfile, id: string) => {
  return profile.characterEquipment?.data?.[id]?.items.find((i) => i.bucketHash === artifactBucket)?.itemInstanceId
}
