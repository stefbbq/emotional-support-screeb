import { ItemType, TransferStatus } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import {
  type BungieClient,
  BungieThrottle,
  type Definition,
  type Membership,
  PendingProfile,
  ProfileReadError,
  composeClient,
} from '../../domain/game.ts'
import { type GearProfile, type ItemDetails, itemDefinition, listOwned } from '../../domain/inventory/inventory.ts'
import type { Operation } from '../execution/operations.ts'
import { catalogDefinition, catalogVersion } from '../../domain/inventory/catalog.ts'
import { socketChoices } from '../planning/sockets.ts'
import { armorMod } from '../planning/armor.ts'
import { vaultBucket } from '../../domain/inventory/inventory.ts'
import type { Timings } from './batch.ts'

// A write path ends with its action name and a slash, as in /Actions/Items/TransferItem/.
const ACTION_SEGMENT = -2
const DEFINITION_ATTEMPTS = 4
const DEFINITION_WORKERS = 4
const FIRST_RETRY_MS = 250
const RETRY_GROWTH = 3

const MAX_INLINE_RETRY_MS = 3_000

export const measure = async <T>(timing: Timings, stage: string, run: () => Promise<T>) => {
  const start = Date.now()
  const metric: Timings[string] = (timing[stage] ??= { calls: 0, ms: 0, errors: 0 })

  metric.calls++

  try {
    return await run()
  } catch (error) {
    if (error instanceof PendingProfile) metric.staleReads = (metric.staleReads ?? 0) + 1
    else metric.errors++
    throw error
  } finally {
    metric.ms += Date.now() - start
  }
}

// Time actual requests without recording credentials, paths, item IDs or payloads.
export const timedClient = (
  base: BungieClient,
  timing: Timings,
  success?: (key: string, mintedAt?: string, stale?: boolean) => void,
  staleAttempt = 0,
) => {
  // Each execution slice uses one definition per hash. A failed or absent
  // response cannot poison the next lookup, even in the same slice.
  const definitions = new Map<string, Promise<Definition | undefined>>()

  return composeClient(base, {
    definition(type, hash) {
      const key = `${type}:${hash}`
      const found = definitions.get(key)

      if (found) return found
      const lookup = measure(timing, 'definition', () => base.definition(type, hash))

      definitions.set(key, lookup)
      void lookup.then(
        (value) => {
          if (!value) definitions.delete(key)
        },
        () => definitions.delete(key),
      )
      return lookup
    },
    loadoutPresets: () => measure(timing, 'presets', () => base.loadoutPresets()),
    profile<T>(m: Membership, c: number[], intent?: 'approval' | 'observe') {
      // Preserve the original request and error budget. Replace a scheduled
      // stale retry with another complete profile, never merge snapshots or
      // retry the mutation. Both inventory and instance views can lag.
      const requiredKey = c.join(',')

      if (staleAttempt && c.includes(Component.CharacterLoadouts)) {
        const views = c.includes(Component.CharacterInventories)
          ? [[], [Component.ItemInstances], [Component.ItemStats], [Component.ItemInstances, Component.ItemStats]]
          : c.includes(Component.CharacterEquipment) && c.includes(Component.ItemSockets)
            ? [[], [Component.ItemStats], [Component.ProfileCurrencies], [Component.ProfileCurrencies, Component.ItemStats]]
            : c.includes(Component.CharacterEquipment)
              ? [[], [Component.ItemInstances], [Component.ItemSockets], [Component.ItemInstances, Component.ItemSockets]]
              : [
                  [],
                  [Component.CharacterEquipment],
                  [Component.CharacterEquipment, Component.ItemInstances],
                  [Component.CharacterEquipment, Component.ItemSockets],
                ]

        c = [...new Set([...c, ...views[staleAttempt % views.length]])]
      }

      const key = c.join(',')

      return measure(timing, requiredKey === '200,206' ? 'readback' : 'profile', async () => {
        try {
          const value = await base.profile<T>(m, c, intent)

          if (!value || typeof value !== 'object') throw new Error('Bungie returned an empty profile.')
          const profile = value as GearProfile

          const required: Record<number, unknown> = {
            [Component.ProfileInventories]: profile.profileInventory?.data?.items,
            [Component.CharacterInventories]: profile.characterInventories?.data,
            [Component.CharacterEquipment]: profile.characterEquipment?.data,
            [Component.CharacterLoadouts]: profile.characterLoadouts?.data,
          }

          const missing = c.filter((component) => component in required && required[component] == null)

          if (missing.length) throw new Error(`Bungie omitted profile components ${missing.join(', ')}.`)
          success?.(key, profile.responseMintedTimestamp)
          staleAttempt = 0
          return value
        } catch (e) {
          if (e instanceof PendingProfile) success?.(key, e.details.observed, true)
          if (e instanceof PendingProfile || e instanceof BungieThrottle) throw e
          throw new ProfileReadError(requiredKey, e)
        }
      })
    },
    async item<T>(m: Membership, id: string, c: number[]) {
      // A timed-out GET has no side effects. Never replay the enclosing
      // action, or retry a throttle, permission error or explicit cancel.
      const read = () => measure(timing, 'item', () => base.item<T>(m, id, c))

      try {
        return await read()
      } catch (e) {
        if (!(e instanceof Error) || (e.name !== 'TimeoutError' && e.message !== 'The operation was aborted due to timeout')) throw e
        return read()
      }
    },
    request<T>(path: string, body?: object, auth?: boolean) {
      return measure(timing, body ? path.split('/').at(ACTION_SEGMENT)! : 'account', () => base.request<T>(path, body, auth))
    },
  })
}

export const requiredDefinitions = async (client: BungieClient, hashes: number[], full = new Set<number>()) => {
  // Compact gear rows prove slot, class and equip limit only. Never use a
  // compact row to infer socket choices, unlocks or transfer eligibility.
  const bundled = (await client.catalogVersion?.()) === catalogVersion
  const pending = [...new Set(hashes)]
  const definitions = new Map<number, Definition>()

  const worker = async () => {
    while (pending.length) {
      const hash = pending.pop()!
      const local = bundled && !full.has(hash) && catalogDefinition(hash)

      if (local) {
        definitions.set(hash, local)
        continue
      }

      for (let attempt = 0; attempt < DEFINITION_ATTEMPTS; attempt++) {
        let delay = FIRST_RETRY_MS * RETRY_GROWTH ** attempt

        try {
          const def = await client.definition(itemDefinition, hash)

          if (def) {
            definitions.set(hash, def)
            break
          }
        } catch (error) {
          if (error instanceof BungieThrottle) {
            if (error.retryAfterMs > MAX_INLINE_RETRY_MS || attempt === DEFINITION_ATTEMPTS - 1) throw error
            delay = error.retryAfterMs
          }
        }

        if (attempt === DEFINITION_ATTEMPTS - 1)
          throw new Error(`Equipment data unavailable for ${hash} after four attempts. No changes made.`)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(DEFINITION_WORKERS, pending.length) }, worker))
  return definitions
}

// Only this preview owns the mutable simulation. Never expose the source snapshot.
export const simulation = (base: BungieClient, snapshot: GearProfile, definitions: Map<number, Definition>) => {
  const items = new Map<string, Promise<ItemDetails>>()

  const client = composeClient(base, {
    transferDefinition: (hash) => base.definition(itemDefinition, hash),
    definition: async (type, hash) => (type === itemDefinition ? definitions.get(hash) : undefined) ?? base.definition(type, hash),
    async profile<T>() {
      return snapshot as T
    },
    async item<T>(member: Membership, id: string) {
      if (!items.has(id))
        items.set(
          id,
          base
            .item<ItemDetails>(member, id, [
              Component.ItemInstances,
              Component.ItemSockets,
              Component.ItemCommonData,
              Component.ItemReusablePlugs,
            ])
            .then((v) => structuredClone(v)),
        )
      return (await items.get(id)) as T
    },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (body) throw new Error('Preview cannot write to Bungie.')
      return base.request<T>(path, body, auth)
    },
  })

  const advance = async (member: Membership, op: Operation) => {
    const { characterId, itemIds, sockets, slot } = op.selection
    const profile = snapshot
    const inventory = profile.characterInventories!.data![characterId].items
    const equipped = profile.characterEquipment!.data![characterId].items

    for (const move of op.vaultMoves ?? []) {
      const index = inventory.findIndex((i) => i.itemInstanceId === move.itemId)

      if (index < 0) throw new Error(`Cannot simulate vaulting ${move.name}.`)
      const [outgoing] = inventory.splice(index, 1)

      profile.profileInventory!.data!.items.push({ ...outgoing, bucketHash: vaultBucket })
    }

    for (const id of itemIds) {
      const item = listOwned(profile).get(id)!

      if (item.location === 'equipped') continue
      const from = item.characterId ? profile.characterInventories!.data![item.characterId].items : profile.profileInventory!.data!.items
      const index = from.findIndex((i) => i.itemInstanceId === id)

      if (index < 0) throw new Error('Unverified transfer source.')
      const [moved] = from.splice(index, 1)

      moved.bucketHash = (await client.definition(itemDefinition, moved.itemHash))?.inventory?.bucketTypeHash ?? moved.bucketHash
      const old = equipped.findIndex((i) => i.bucketHash === moved.bucketHash)

      if (old >= 0) {
        const [displaced] = equipped.splice(old, 1)

        inventory.push({ ...displaced, transferStatus: (displaced.transferStatus ?? 0) & ~TransferStatus.Equipped })
      }

      equipped.push(moved)
    }

    for (const s of sockets) {
      const item = await client.item<ItemDetails>(member, s.itemId, [
        Component.ItemInstances,
        Component.ItemSockets,
        Component.ItemCommonData,
        Component.ItemReusablePlugs,
      ])

      const socket = item.sockets!.data!.sockets[s.socketIndex]
      const energy = item.instance?.data?.energy

      const a = armorMod(socket.plugHash),
        b = armorMod(s.plugHash)

      if (a && b && energy) {
        energy.energyUsed += b.cost - a.cost
        energy.energyUnused = energy.energyCapacity - energy.energyUsed
      }

      // An active Hunter aspect can carry a duplicate-selection failure on
      // its own socket. Once displaced, the preview can restore that exact
      // plug there. Live execution still re-reads eligibility from Bungie.
      const hash = item.item?.data?.itemHash
      const old = socket.plugHash

      socket.plugHash = s.plugHash

      if (
        old &&
        old !== s.plugHash &&
        socket.isEnabled !== false &&
        hash &&
        definitions.get(hash)?.itemType === ItemType.Subclass &&
        !item.sockets!.data!.sockets.some((x) => x.plugHash === old)
      ) {
        const choices = await socketChoices(client, definitions.get(hash)!, item, profile, characterId, s.socketIndex, false)
        const prior = choices.find((p) => p.plugHash === old)

        if (prior?.canInsert === false && prior.failureIndexes?.length === 1 && prior.failureIndexes[0] === 1) {
          // Shadow a shared unlock on this socket alone. The other aspect
          // socket and other characters must keep their own restrictions.
          const reusable = (item.reusablePlugs ??= {})
          const data = (reusable.data ??= { plugs: {} })
          const plugs = (data.plugs[s.socketIndex] ??= [])

          data.plugs[s.socketIndex] = [{ plugItemHash: old, canInsert: true }, ...plugs.filter((p) => p.plugItemHash !== old)]
        }
      }
    }

    profile.characterLoadouts!.data![characterId].loadouts[slot! - 1] = {
      ...op.presets!,
      items: itemIds.map((itemInstanceId) => ({ itemInstanceId })),
    }
  }

  return { ...client, snapshot, advance }
}
