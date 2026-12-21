import assert from 'node:assert/strict'

import { armorMod } from '../../src/domain/builds/mods.ts'
import { BungieRejection, BungieThrottle } from '../../src/domain/game.ts'
import { playerReads, profileReaders } from '../../src/infrastructure/cache/playerReads.ts'
import { vault } from './account.mjs'

const random = (seed) => {
  // xorshift32. Keep the generator and fault order stable for replay.
  let x = (seed ^ 0x9e3779b9) >>> 0

  return (max) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % max
  }
}

export const simulator = (
  account,
  seed,
  tick,
  { faults = [], maxLag = 6000, socketMs, historyLimit = 16, splitItems = false, returnItem = false } = {},
) => {
  const { state, definitions, details } = account

  const pick = random(seed),
    pending = new Set(faults)

  const commits = [],
    events = [],
    replicas = new Map(),
    history = []

  const clone = structuredClone
  const iso = (ms) => new Date(ms).toISOString()
  let evidence
  const table = (rows, key) => ({ data: Object.fromEntries(Object.entries(rows).map(([id, value]) => [id, { [key]: value }])) })

  const publish = (kind) => {
    history.push({ at: Date.now(), state: clone(state), kind })
    if (history.length > historyLimit) history.shift()
  }

  publish('initial')

  const fire = (name) => {
    if (!pending.delete(name)) return false
    events.push(name)
    return true
  }

  // Separate views may disagree about which committed version is visible.
  // A returning request can even be older than the preceding observation.
  const view = (key) => {
    tick(15 + pick(80))
    if (commits.length && fire('read-error')) throw Error('Transient profile error')
    if (!replicas.has(key)) replicas.set(key, pick(maxLag + 1))
    const cutoff = Date.now() - replicas.get(key)
    let snapshot = history.findLast((row) => row.at <= cutoff) ?? history[0]

    if (commits.length && fire('regress')) {
      snapshot = history[0]
      return { data: snapshot.state, mint: iso(snapshot.at - 75000) }
    }

    const latest = history.at(-1)

    return { data: snapshot.state, mint: iso(snapshot === latest ? Date.now() : snapshot.at) }
  }

  const itemDetails = (s, id) => {
    const item = [...s.vault, ...Object.values(s.carried).flat(), ...Object.values(s.worn).flat()].find((i) => i.itemInstanceId === id)

    const row = clone({
      ...details[id],
      item: { data: item },
      sockets: { data: { sockets: s.plugs[id].map((plugHash) => ({ plugHash, isEnabled: true })) } },
    })

    const energy = row.instance.data.energy

    if (energy) {
      energy.energyUsed = s.plugs[id].reduce((sum, h) => sum + (armorMod(h)?.cost ?? 0), 0)
      energy.energyUnused = energy.energyCapacity - energy.energyUsed
    }

    return row
  }

  const base = {
    membership: async () => ({ membershipId: '99', membershipType: 3 }),
    catalogVersion: async () => undefined,
    definition: async (type, hash) =>
      type === 'DestinyInventoryBucketDefinition' ? { itemCount: hash === vault ? 1300 : 10 } : definitions.get(hash),
    loadoutPresets: async () => ({ loadoutNameHashes: [2755629636], loadoutColorHashes: [1693821585], loadoutIconHashes: [1143786719] }),
    async profile(_, components) {
      const { data: s, mint } = view(`profile:${components.join(',')}`)
      const has = (n) => components.includes(n)

      return clone({
        responseMintedTimestamp: mint,
        characters: { data: s.characters },
        ...(has(102) && { profileInventory: { data: { items: s.vault } } }),
        ...(has(201) && { characterInventories: table(s.carried, 'items') }),
        ...(has(205) && { characterEquipment: table(s.worn, 'items') }),
        ...(has(206) && { characterLoadouts: table(s.slots, 'loadouts') }),
        ...(has(305) && {
          itemComponents: {
            ...(has(300) && {
              instances: { data: Object.fromEntries(s.worn['1'].map(({ itemInstanceId: id }) => [id, itemDetails(s, id).instance.data])) },
            }),
            ...(has(310) && {
              reusablePlugs: {
                data: Object.fromEntries(s.worn['1'].map(({ itemInstanceId: id }) => [id, details[id].reusablePlugs.data])),
              },
            }),
            sockets: {
              data: Object.fromEntries(
                Object.entries(s.plugs).map(([id, p]) => [id, { sockets: p.map((plugHash) => ({ plugHash, isEnabled: true })) }]),
              ),
            },
          },
        }),
      })
    },
    async item(_, id, components) {
      const { data: s } = view(`item:${components.join(',')}${splitItems ? `:${id}` : ''}`)
      const result = itemDetails(s, id)

      // Bungie omits the common item identity unless ItemCommonData was requested.
      if (!components.includes(307)) delete result.item
      return result
    },
    async request(path, body) {
      tick(body.plug && socketMs ? socketMs : 25 + pick(100))
      const action = path.split('/').at(-2)

      if (fire('throttle')) throw new BungieThrottle('Slow down', 3000)
      const { characterId: character, itemId: id } = body

      const carried = state.carried[character],
        worn = state.worn[character]

      let result = 1

      if (action === 'TransferItem') {
        const from = body.transferToVault ? carried : state.vault
        const to = body.transferToVault ? state.vault : carried
        const bucket = body.transferToVault ? vault : definitions.get(body.itemReferenceHash).inventory.bucketTypeHash

        if (to.filter((i) => i.bucketHash === bucket).length >= (body.transferToVault ? 1300 : 9))
          throw new BungieRejection('No room', 1642)
        const index = from.findIndex((i) => i.itemInstanceId === id)

        if (index < 0) throw new BungieRejection('Missing source', 1623)
        const [moving] = from.splice(index, 1)

        moving.bucketHash = bucket
        to.push(moving)
      } else if (action === 'EquipItems') {
        const partial = body.itemIds.length > 1 && fire('partial')

        result = {
          equipResults: body.itemIds.map((itemInstanceId, n) => {
            const index = carried.findIndex((i) => i.itemInstanceId === itemInstanceId)

            if (index < 0 || (n === 1 && partial)) return { itemInstanceId, equipStatus: 1623 }

            const slot = worn.findIndex((i) => i.bucketHash === carried[index].bucketHash)

            ;[worn[slot], carried[index]] = [carried[index], worn[slot]]
            return { itemInstanceId, equipStatus: 1 }
          }),
        }
      } else if (action === 'InsertSocketPlugFree') {
        if (
          !details[id].reusablePlugs.data.plugs[body.plug.socketIndex].some((p) => p.canInsert && p.plugItemHash === body.plug.plugItemHash)
        )
          throw new BungieRejection('Locked plug', 1655)
        const next = state.plugs[id].with(body.plug.socketIndex, body.plug.plugItemHash)

        if (next.reduce((n, h) => n + (armorMod(h)?.cost ?? 0), 0) > 10) throw new BungieRejection('Energy exceeded', 1655)
        state.plugs[id] = next
        if (returnItem) result = { item: itemDetails(state, id) }
      } else if (action === 'SnapshotLoadout') {
        state.slots[character][body.loadoutIndex] = {
          ...body,
          items: worn.map(({ itemInstanceId }) => ({ itemInstanceId, plugItemHashes: [...state.plugs[itemInstanceId]] })),
        }
      } else throw Error(`Unexpected action ${action}`)
      commits.push({ action, body: clone(body), result: clone(result) })
      publish(action)
      if (fire(`lost:${action}`)) throw Error('Connection dropped after commit')
      return result
    },
  }

  return {
    base,
    commits,
    events,
    replicas,
    // Simulate a new Worker invocation, keeping only durable player evidence.
    connect: () => profileReaders(base, playerReads(), { update: async (_, reduce) => (evidence = reduce(evidence)) }, 'demo').fresh,
    external(change) {
      change(state)
      publish('external')
      events.push('external')
    },
    checkFaults() {
      assert.deepEqual([...pending], [], 'A requested fault was never exercised')
    },
  }
}
