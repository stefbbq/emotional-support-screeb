import { HOUR_MS } from '../../shared/time.ts'
import { Component } from '../../domain/components.ts'
import { type Write, actions, asWrite, changedBy } from '../../domain/actions.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership, PendingProfile, composeClient } from '../../domain/game.ts'
import { type GearProfile, gearSlots, listOwned } from '../../domain/inventory/inventory.ts'

const IN_FLIGHT_TTL_MS = 5_000
const WRITE_FENCE_MS = 90_000
const MAX_CACHED_READS = 8

type ExpectedLocation = { character?: string; equipped?: boolean; until: number }
type Evidence = {
  expected?: Record<string, ExpectedLocation>
  // Version 1 mixed timestamps from independent endpoints. Never import its
  // read high-water mark or pre-dispatch timestamp as evidence of a write.
  changedAt?: Partial<Record<'inventory' | 'equipment' | 'loadouts' | 'sockets', number>>
  expiresAt: number
}

const INVENTORY_AND_GEAR_COMPONENTS: number[] = [
  Component.ProfileInventories,
  Component.CharacterInventories,
  Component.CharacterEquipment,
  Component.CharacterLoadouts,
]

export type EvidenceStore = {
  update(key: string, reduce: (old?: Evidence) => Evidence): Promise<Evidence>
}

// This instance belongs to one player object. Completed values only are shared
// across requests. Cloudflare cannot share pending I/O across request contexts.
export const playerReads = (now = Date.now) => {
  const values = new Map<string, { expires: number; value: unknown }>()
  let generation = 0
  let writing = 0

  const invalidate = () => {
    generation++
    values.clear()
  }

  const pending = new Map<string, Promise<void>>()

  const scope = (identity: string) => {
    return async function read<T>(key: string, fetch: () => Promise<T>, complete: (value: T) => boolean): Promise<T> {
      const epoch = generation
      const id = JSON.stringify([identity, epoch, key])
      const hit = values.get(id)

      if (hit && hit.expires > now()) return structuredClone(hit.value as T)
      if (writing) return fetch()
      // Only signal completion across request contexts. No response stream
      // or pending fetch is used by another Worker invocation.
      const wait = pending.get(id)

      if (wait) {
        await wait
        return read(key, fetch, complete)
      }

      const expires = now() + IN_FLIGHT_TTL_MS

      const load = fetch()
        .then((value) => {
          if (epoch === generation && expires > now() && complete(value)) {
            values.delete(id)
            values.set(id, { value, expires })
            if (values.size > MAX_CACHED_READS) values.delete(values.keys().next().value!)
          }

          return value
        })
        .finally(() => pending.delete(id))

      pending.set(
        id,
        load.then(
          () => {},
          () => {},
        ),
      )
      return structuredClone(await load)
    }
  }

  return {
    scope,
    invalidate,
    begin: () => {
      writing++
      invalidate()
    },
    end: () => {
      writing--
      invalidate()
    },
  }
}

const complete = (profile: GearProfile, components: number[]) => {
  const data: Record<number, unknown> = {
    [Component.ProfileInventories]: profile.profileInventory?.data,
    [Component.ProfileCurrencies]: profile.profileCurrencies?.data,
    [Component.Characters]: profile.characters?.data,
    [Component.CharacterInventories]: profile.characterInventories?.data,
    [Component.CharacterEquipment]: profile.characterEquipment?.data,
    [Component.CharacterLoadouts]: profile.characterLoadouts?.data,
    [Component.ItemInstances]: profile.itemComponents?.instances?.data,
    [Component.ItemStats]: profile.itemComponents?.stats?.data,
    [Component.ItemSockets]: profile.itemComponents?.sockets?.data,
    [Component.ItemReusablePlugs]: profile.itemComponents?.reusablePlugs?.data,
  }

  return components.every((c) => data[c] != null)
}

const equipped = (profile: GearProfile) => {
  const data = profile.characterEquipment?.data

  return (
    data &&
    JSON.stringify(
      Object.entries(data)
        .flatMap(([id, row]) => row.items.filter((i) => gearSlots[i.bucketHash]).map((i) => [id, i.bucketHash, i.itemInstanceId]))
        .sort(),
    )
  )
}

// Keep an intent across request boundaries even if a POST response is lost.
// The operation journal owns retry safety. These short-lived expectations
// guard fresh previews through a separate MCP connection or after eviction.
const predict = (write: Write | undefined, until: number): Record<string, ExpectedLocation> => {
  if (write?.path === actions.transfer && write.body.itemId)
    return { [write.body.itemId]: { character: write.body.transferToVault ? undefined : write.body.characterId, until } }

  if (write?.path === actions.equip && write.body.itemIds) {
    const { characterId, itemIds } = write.body

    return Object.fromEntries(itemIds.map((id) => [id, { character: characterId, equipped: true, until }]))
  }

  return {}
}

const reconcile = (expected: Evidence['expected'], profile: GearProfile, now: number) => {
  if (!expected) return
  const owned = listOwned(profile)

  const pending = Object.entries(expected).filter(([id, want]) => {
    const item = owned.get(id)

    if (want.until <= now) return false
    if (!item) return true
    if (!want.character) return item.location !== 'vault'
    return item.characterId !== want.character || (want.equipped && item.location !== 'equipped')
  })

  return pending.length ? Object.fromEntries(pending) : undefined
}

export const profileReaders = (
  base: BungieClient,
  cache: ReturnType<typeof playerReads>,
  store: EvidenceStore,
  identity: string,
  now = Date.now,
) => {
  const cached = cache.scope(identity)
  let member: Membership | undefined
  const key = (m: Membership) => `evidence:${m.membershipType}:${m.membershipId}`

  const update = (m: Membership, reduce: (old: Evidence) => Evidence) =>
    store.update(key(m), (old) => reduce(old && old.expiresAt > now() ? old : { expiresAt: now() + HOUR_MS }))

  const profile = async <T>(m: Membership, components: number[], intent?: 'approval' | 'observe'): Promise<T> => {
    member = m

    const [read, probe] = await Promise.all([
      base.profile<GearProfile>(m, components),
      intent === 'approval' && components.includes(Component.CharacterEquipment)
        ? base.profile<GearProfile>(m, [Component.Characters, Component.CharacterEquipment])
        : undefined,
    ])

    if (intent === 'observe' || !components.some((c) => INVENTORY_AND_GEAR_COMPONENTS.includes(c))) return read as T
    const time = Date.parse(read.responseMintedTimestamp ?? '')
    const gear = components.includes(Component.CharacterEquipment) ? equipped(read) : undefined

    // Different component sets are cached independently upstream. Compare
    // gear when the snapshots disagree, never advance a global floor on GET.
    const old = await update(m, (prior) => {
      if (
        !prior.expected ||
        !gear ||
        !components.includes(Component.CharacterInventories) ||
        !components.includes(Component.ProfileInventories)
      )
        return prior
      const expected = reconcile(prior.expected, read, now())

      if (expected && Object.keys(expected).length === Object.keys(prior.expected).length) return prior
      return { ...prior, expected }
    })

    const inventory = components.includes(Component.ProfileInventories) || components.includes(Component.CharacterInventories)
    const writes = old.changedAt ?? {}

    const lastWrite = Math.max(
      inventory ? (writes.inventory ?? 0) : 0,
      components.includes(Component.CharacterEquipment) || inventory ? (writes.equipment ?? 0) : 0,
      components.includes(Component.CharacterLoadouts) ? (writes.loadouts ?? 0) : 0,
      components.includes(Component.ItemSockets) ? (writes.sockets ?? 0) : 0,
    )

    const details = {
      observed: read.responseMintedTimestamp,
      lastWrite: lastWrite || undefined,
      ageMs: Number.isFinite(time) ? Math.max(0, now() - time) : undefined,
    }

    if (gear && probe) {
      const probeTime = Date.parse(probe.responseMintedTimestamp ?? '')

      if ((!Number.isFinite(time) || !Number.isFinite(probeTime) || probeTime >= time) && equipped(probe) !== gear)
        throw new PendingProfile('Inventory and equipment disagree. Refresh before planning moves.', {
          ...details,
          latest: probe.responseMintedTimestamp,
        })
    }

    if (intent === 'approval' && old.expected && Object.values(old.expected).some((e) => e.until > now()))
      throw new PendingProfile('Waiting for recent transfers or equipment to appear before planning moves.', details)
    // Slot readback and per-operation equipment checks have their own
    // expected contents. Only preflight and inventory moves need this fence.
    if ((inventory || intent === 'approval') && lastWrite && time < lastWrite && now() - lastWrite < WRITE_FENCE_MS)
      throw new PendingProfile('The inventory snapshot predates a submitted change.', details)
    return read as T
  }

  const fresh = composeClient(base, {
    profile,
    async membership(id) {
      return (member = await base.membership(id))
    },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (!body) return base.request<T>(path, body, auth)
      cache.begin()
      const target = member
      const at = now()
      const changes = predict(asWrite(path, body), at + WRITE_FENCE_MS)

      const record = async () => {
        if (!target) return
        const kind = changedBy(path)

        await update(target, (prior) => ({
          // Independent socket writes can acknowledge in reverse order.
          expiresAt: Math.max(prior.expiresAt, at + HOUR_MS),
          changedAt: { ...prior.changedAt, [kind]: Math.max(prior.changedAt?.[kind] ?? 0, at) },
          expected: Object.keys(changes).length ? { ...prior.expected, ...changes } : prior.expected,
        }))
      }

      try {
        let result: T

        try {
          result = await base.request<T>(path, body, auth)
        } catch (error) {
          // A lost response may have committed. The pre-dispatch journal
          // remains authoritative for replay safety, even after a restart.
          if (!(error instanceof BungieRejection || error instanceof BungieThrottle)) await record()
          throw error
        }

        const rows = (result as { equipResults?: { itemInstanceId: string; equipStatus: number }[] })?.equipResults

        if (Array.isArray(rows)) {
          for (const row of rows) if (row?.equipStatus > 1) delete changes[row.itemInstanceId]
          if (path === actions.equip && !Object.keys(changes).length) return result
        }

        await record()
        return result
      } finally {
        cache.end()
      }
    },
  })

  const browse = composeClient(fresh, {
    profile<T>(m: Membership, components: number[]) {
      const canonical = [...new Set(components)].sort((a, b) => a - b)

      return cached(
        `${key(m)}/${canonical.join(',')}`,
        () => profile<T>(m, components, 'observe'),
        (value) => complete(value as GearProfile, components),
      )
    },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (body) throw new Error('Read-only inventory request.')
      return base.request<T>(path, body, auth)
    },
  })

  return { fresh, browse }
}
