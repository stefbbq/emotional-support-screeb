import { test } from 'node:test'
import assert from 'node:assert/strict'

import { playerReads, profileReaders } from '../../src/infrastructure/cache/playerReads.ts'
import { collectExpired, ensureIndex } from '../../src/infrastructure/storage/expiry.ts'
import { wake } from '../../src/infrastructure/storage/alarm.ts'
import { actions } from '../../src/domain/actions.ts'
import { BungieClient } from '../../src/infrastructure/bungie/bungie.ts'
import { PendingProfile } from '../../src/domain/game.ts'
import { requiredDefinitions } from '../../src/application/queue/simulation.ts'

const member = { membershipType: 3, membershipId: '19' }

const readerFixture = () => {
  let now = 100000
  const cache = playerReads(() => now)
  const records = new Map()

  const evidence = {
    update: async (key, fn) => {
      const row = fn(structuredClone(records.get(key)))

      records.set(key, row)
      return row
    },
  }

  const requests = []

  const base = new (class extends BungieClient {
    async request(path, body) {
      requests.push(path)

      if (body) {
        if (this.lost) throw Error('timeout')
        return 1
      }

      const gearOnly = path.includes('components=200,205')
      const time = gearOnly ? (this.newest ?? now) : (this.old ?? now)
      const id = gearOnly && this.newest ? '2' : '1'

      return {
        responseMintedTimestamp: new Date(time).toISOString(),
        characters: { data: {} },
        characterEquipment: { data: { 1: { items: [{ bucketHash: 1498876634, itemInstanceId: id }] } } },
        ...(!this.partial && { characterInventories: { data: { 1: { items: [] } } } }),
      }
    }
  })()

  return { requests, base, advance: (n) => (now += n), readers: (grant = 'a') => profileReaders(base, cache, evidence, grant, () => now) }
}

test('five second read cache coalesces, isolates connections and expires without extending on a hit', async (t) => {
  const { requests, readers, advance } = readerFixture()
  const { browse, fresh } = readers()
  const read = () => browse.profile(member, [200, 201])
  const [a, b] = await Promise.all([read(), readers().browse.profile(member, [201, 200])])

  assert.equal(requests.length, 1)
  a.characters.data.bad = true
  assert.equal(b.characters.data.bad, undefined)
  advance(4999)
  assert.equal((await readers().browse.profile(member, [200, 201])).characters.data.bad, undefined)
  assert.equal(requests.length, 1)
  t.diagnostic('3 equivalent inventory reads used 1 upstream request')
  advance(1)
  await read()
  await readers('b').browse.profile(member, [200, 201])
  await browse.profile({ ...member, membershipId: '2' }, [200, 201])
  await fresh.profile(member, [200, 201])
  assert.equal(requests.length, 5)
  const other = readerFixture()

  await other.readers().browse.profile(member, [200, 201])
  assert.equal(other.requests.length, 1)
})

test('partial responses and errors never stick, late reads cannot refill after invalidation', async () => {
  const { requests, base, readers } = readerFixture()
  const { browse } = readers()

  base.partial = true
  for (let n = 0; n < 2; n++) await browse.profile(member, [200, 201])
  assert.equal(requests.length, 2)
  const cache = playerReads()
  const read = cache.scope('user')
  let ready

  const pending = read(
    'key',
    () => new Promise((resolve) => (ready = resolve)),
    () => true,
  )

  cache.invalidate()
  ready(1)
  await pending
  await assert.rejects(
    read(
      'key',
      async () => {
        throw Error('offline')
      },
      () => true,
    ),
  )
  assert.equal(
    await read(
      'key',
      async () => 2,
      () => true,
    ),
    2,
  )
})

test('direct save or lost transfer invalidates all grants and blocks pre-write previews after restart', async () => {
  for (const lost of [false, true]) {
    const { base, readers, advance, requests } = readerFixture()

    const a = readers(),
      b = readers('b')

    await b.browse.profile(member, [200, 201])
    await a.fresh.profile(member, [200, 205])
    advance(500)
    base.lost = lost
    await a.fresh.request(lost ? actions.transfer : actions.snapshotLoadout, {}).catch(() => {})
    base.old = 100000
    await assert.rejects(readers().fresh.profile(member, [200, 201, 205, 206, 305]), PendingProfile)
    assert.ok(await b.browse.profile(member, [200, 201]))
    advance(1)
    base.old = 100501
    await readers().fresh.profile(member, [200, 201])
    assert.equal(requests.filter((p) => p.endsWith('components=200,201')).length, 3)
  }
})

test('80 seconds of stale inventory cannot replace a newer equipment observation', async () => {
  const { readers, base, advance } = readerFixture()

  base.old = 100000
  advance(80000)
  base.newest = 180000
  const read = () => readers().fresh.profile(member, [102, 200, 201, 205, 206, 305], 'approval')

  await assert.rejects(read(), (e) => e instanceof PendingProfile && e.details.ageMs === 80000)
  await readers('another').fresh.profile(member, [200, 205])
  await assert.rejects(read(), PendingProfile)
  base.old = 180001
  await read()
})

test('cold definition lookups are bounded, retried and deduplicated', async () => {
  let calls = 0,
    active = 0,
    peak = 0,
    cold = true

  const defs = await requiredDefinitions(
    {
      definition: async (_, hash) => {
        calls++
        peak = Math.max(peak, ++active)
        await Promise.resolve()
        active--

        if (hash === 1 && cold) {
          cold = false
          throw Error('temporarily unavailable')
        }

        return { name: String(hash) }
      },
    },
    [1, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  )

  assert.equal(defs.size, 10)
  assert.equal(calls, 11)
  assert.equal(peak, 4)
})

test('legacy records index once, then alarm checks one ordered prefix per tick', async (t) => {
  const rows = new Map([
    ['plan:1:abc', { expiresAt: 100, writes: { save: 'accepted' } }],
    ['loot:1', { expiresAt: 200 }],
  ])

  const scans = []

  const store = {
    get: async (k) => rows.get(k),
    put: async (k, v) => rows.set(k, v),
    delete: async (k) => rows.delete(k),
    getAlarm: async () => null,
    setAlarm: async () => {},
    transaction: async (fn) => fn(store),
    list: async ({ prefix }) => {
      scans.push(prefix)
      return new Map([...rows].filter(([k]) => k.startsWith(prefix)).sort())
    },
  }

  await ensureIndex(store)
  scans.length = 0
  for (let i = 0; i < 10; i++) assert.equal(await collectExpired(store, i), 100)
  assert.deepEqual(scans, Array(10).fill('expiry:'))
  t.diagnostic('10 queue ticks used 10 bounded index scans instead of 30 full record scans')
  assert.equal(await collectExpired(store, 100), 200)
  assert.ok(!rows.has('plan:1:abc') && !rows.has('reserved:plan:1:abc') && rows.has('loot:1'))
})

test('public definitions use the manifest version and evict unsuccessful lookups', async () => {
  const cache = new Map()
  let requests = 0

  class Client extends BungieClient {
    constructor(version) {
      super(cache)
      this.version = version
    }
    async catalogVersion() {
      return this.version
    }
    async request() {
      requests++
      if (requests === 1) throw Error('offline')
      return { name: this.version }
    }
  }

  const a = new Client('first')

  assert.equal(await a.definition('item', 1), undefined)
  assert.equal((await a.definition('item', 1)).name, 'first')
  assert.equal((await new Client('first').definition('item', 1)).name, 'first')
  assert.equal((await new Client('second').definition('item', 1)).name, 'second')
  assert.equal(requests, 3)
})

test('a newer timestamp alone cannot authorize moves while an equipment change is missing', async () => {
  const { base, readers, advance } = readerFixture()
  const fresh = readers().fresh
  const profile = base.profile.bind(base)

  base.profile = async (m, c) => ({ ...(await profile(m, c)), profileInventory: { data: { items: [] } } })
  await fresh.profile(member, [200, 205])
  await fresh.request(actions.equip, { itemIds: ['2'], characterId: '1' })
  advance(500)
  await assert.rejects(
    readers('other').fresh.profile(member, [102, 200, 201, 205, 206, 305], 'approval'),
    (e) => e instanceof PendingProfile && e.details.lastWrite === 100000,
  )
  base.profile = async (m, c) => ({
    ...(await profile(m, c)),
    profileInventory: { data: { items: [] } },
    characterEquipment: { data: { 1: { items: [{ bucketHash: 1498876634, itemInstanceId: '2' }] } } },
  })
  advance(300)
  await readers('other').fresh.profile(member, [102, 200, 201, 205, 206, 305], 'approval')
})

test('Hunter read order, waiting, rejection and throttling cannot advance a write threshold', async () => {
  const { BungieRejection, BungieThrottle } = await import('../../src/domain/game.ts')
  const { base, readers, advance } = readerFixture()
  const { fresh, browse } = readers()

  base.old = Date.parse('2026-12-16T23:53:58.937Z')
  base.newest = Date.parse('2026-12-16T23:54:05.175Z')

  for (let pass = 0; pass < 3; pass++) {
    await fresh.profile(member, [200, 205])
    await fresh.profile(member, [200, 206])
    assert.equal((await browse.profile(member, [200, 201])).responseMintedTimestamp, '2026-12-16T23:53:58.937Z')
    await fresh.profile(member, [102, 200, 201, 205])
    await assert.rejects(
      fresh.profile(member, [102, 200, 201, 205, 206], 'approval'),
      (e) => e instanceof PendingProfile && !e.details.lastWrite,
    )
    advance(9000)
  }

  base.old = 99999
  const read = base.request.bind(base)

  for (const error of [new BungieRejection('refused', 1642), new BungieThrottle('throttle', 3000)]) {
    base.request = async (p, b) => {
      if (b) throw error
      return read(p, b)
    }

    await assert.rejects(fresh.request(actions.transfer, { itemId: '1', characterId: '1' }))
    await fresh.profile(member, [102, 200, 201, 205])
  }

  base.request = async (p, b) => (b ? { equipResults: [{ itemInstanceId: '1', equipStatus: 1641 }] } : read(p, b))
  await fresh.request(actions.equip, { itemIds: ['1'], characterId: '1' })
  await fresh.profile(member, [102, 200, 201, 205])
})

test('legacy future timestamps cannot poison current read paths', async () => {
  const { base } = readerFixture()
  const old = { mint: 200000, before: 199999, lastWrite: 180000, equipment: 'old', expiresAt: 300000 }
  const { fresh } = profileReaders(base, playerReads(), { update: async (k, reduce) => reduce(old) }, 'old', () => 100000)

  await fresh.profile(member, [102, 200, 201, 205, 206, 305], 'approval')
})

test('a matching manifest resolves Gjallarhorn without the remote lookup and keeps socket definitions complete', async () => {
  const { catalogVersion } = await import('../../src/domain/inventory/catalog.ts')
  let calls = 0

  const client = {
    catalogVersion: async () => catalogVersion,
    definition: async () => {
      calls++
      return { sockets: { socketEntries: [] } }
    },
  }

  const gear = await requiredDefinitions(client, [1363886209])

  assert.equal(gear.get(1363886209).displayProperties.name, 'Gjallarhorn')
  assert.equal(calls, 0)
  const full = await requiredDefinitions(client, [1363886209], new Set([1363886209]))

  assert.ok(full.get(1363886209).sockets)
  assert.equal(calls, 1)
})

test('memberships are read once per grant, copied on reuse and read again once the cache empties', async () => {
  let requests = 0,
    saved

  const accounts = {
    get: () => saved && structuredClone(saved),
    set: (value) => {
      saved = structuredClone(value)
    },
  }

  class Client extends BungieClient {
    constructor(cache) {
      super(new Map(), cache)
    }
    async request() {
      requests++
      return { primaryMembershipId: '19', destinyMemberships: [member], bungieNetUser: {} }
    }
  }

  const first = new Client(accounts)

  assert.equal((await first.membership()).membershipId, '19')
  await first.account()
  assert.equal((await new Client(accounts).membership('19')).membershipId, '19')
  assert.equal(requests, 1)
  await assert.rejects(new Client(accounts).membership('20'), /does not belong/)
  saved = undefined
  await new Client(accounts).account()
  assert.equal(saved.primaryMembershipId, '19')
  await new Client().account()
  assert.equal(requests, 3)
})

test('a full definition cache evicts the least recently used entry', async () => {
  const cache = new Map()
  let requests = 0

  class Client extends BungieClient {
    constructor() {
      super(cache)
    }
    async catalogVersion() {
      return 'v'
    }
    async request() {
      requests++
      return { name: 'x' }
    }
  }

  const client = new Client()

  for (let hash = 0; hash < 512; hash++) await client.definition('item', hash)
  await client.definition('item', 0)
  await client.definition('item', 512)
  assert.equal(requests, 513)
  assert.equal(cache.size, 512)
  assert.ok(cache.has('v/item/0') && !cache.has('v/item/1'))
})

test('the shared alarm only moves earlier', async () => {
  let alarm = null
  const sets = []

  const storage = {
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      alarm = at
      sets.push(at)
    },
  }

  for (const at of [500, 900, 500, 100]) await wake(storage, at)
  assert.deepEqual(sets, [500, 100])
})
