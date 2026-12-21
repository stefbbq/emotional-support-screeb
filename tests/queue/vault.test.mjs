import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BungieClient, BungieRejection } from '../../src/infrastructure/bungie/bungie.ts'
import { PreviewBlocked } from '../../src/application/queue/batch.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { receipt, summary } from '../../src/application/queue/receipt.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { createBatchRunner, tickQueue } from '../../src/infrastructure/storage/batchRunner.ts'
import { queueTools } from '../../src/infrastructure/storage/queueTools.ts'
import { vaultBucket } from '../../src/application/planning/vault.ts'
import { equipBuild } from '../../src/application/execution/equip.ts'

const kinetic = 1498876634,
  energy = 2465295065

const member = { membershipType: 3, membershipId: '99' }
const build = (slot, ...ids) => ({ slot, itemIds: ids.map(String), sockets: [], overwrite: false })

const fixture = (capacity = 2, maxVault = 20) => {
  const db = new Map()
  const store = { getPlan: async (id) => structuredClone(db.get(id)), storePlan: async (id, value) => db.set(id, structuredClone(value)) }
  const item = (id, bucketHash = kinetic) => ({ itemInstanceId: String(id), itemHash: id, bucketHash })
  const equipped = [{ ...item(1), transferStatus: 1 }, item(100, energy)]
  const carried = [item(2)]
  const vault = Array.from({ length: 10 }, (_, i) => item(i + 10, vaultBucket))
  const other = []
  const loadouts = Array.from({ length: 20 }, () => ({ items: [], nameHash: 0, iconHash: 0, colorHash: 0 }))

  const state = {
    characters: { data: { 1: { characterId: '1', classType: 1 }, 2: { characterId: '2', classType: 2 } } },
    profileInventory: { data: { items: vault } },
    characterEquipment: { data: { 1: { items: equipped }, 2: { items: [] } } },
    characterInventories: { data: { 1: { items: carried }, 2: { items: other } } },
    characterLoadouts: { data: { 1: { loadouts } } },
  }

  const actions = []
  const bucket = (id) => ([200, 201].includes(+id) ? 953998645 : [300, 301].includes(+id) ? 14239492 : Number(id) >= 100 ? energy : kinetic)

  const client = new (class extends BungieClient {
    async definition(type, hash) {
      if (type === 'DestinyInventoryBucketDefinition') return { itemCount: hash === vaultBucket ? maxVault : capacity + 1 }
      return { itemType: 3, inventory: { bucketTypeHash: bucket(hash) }, displayProperties: { name: `Gear ${hash}` } }
    }
    async loadoutPresets() {
      return { loadoutNameHashes: [1, 2, 3], loadoutColorHashes: [4], loadoutIconHashes: [5] }
    }
    async request(path, body) {
      if (!body) return structuredClone(state)

      if (path.endsWith('/TransferItem/')) {
        const { itemId: id, transferToVault: out, characterId } = body
        const inventory = characterId === '1' ? carried : other

        const from = out ? inventory : vault,
          to = out ? vault : inventory

        const i = from.findIndex((x) => x.itemInstanceId === id)

        assert.ok(i >= 0, `source must have item ${id}`)
        if (out) assert.ok(vault.length < maxVault, 'vault full')
        else assert.ok(to.filter((x) => x.bucketHash === bucket(id)).length < capacity, 'inventory full')
        actions.push((out ? 'vault ' : 'pull ') + id)

        const publish = () => {
          const [moving] = from.splice(i, 1)

          moving.bucketHash = out ? vaultBucket : bucket(id)
          to.push(moving)
        }

        if (this.delay && out) {
          this.publish = publish
          throw Error('lost transfer response')
        }

        publish()
        return
      }

      if (path.endsWith('/EquipItems/')) {
        for (const id of body.itemIds) {
          const i = carried.findIndex((x) => x.itemInstanceId === id)

          assert.ok(i >= 0)

          const j = equipped.findIndex((x) => x.bucketHash === bucket(id))

          ;[carried[i], equipped[j]] = [equipped[j], carried[i]]
          carried[i].transferStatus = 0
        }

        return { equipResults: body.itemIds.map((itemInstanceId) => ({ itemInstanceId, equipStatus: 1 })) }
      }

      assert.ok(path.endsWith('/SnapshotLoadout/'))
      loadouts[body.loadoutIndex] = { ...body, items: structuredClone(equipped) }
      actions.push(`save ${body.loadoutIndex + 1}`)
    }
  })()

  return {
    client,
    store,
    actions,
    carried,
    vault,
    equipped,
    other,
    loadouts,
    item,
    db,
    preview: (builds, keep) => previewBatch(client, member, '1', builds, 1, store, keep),
    step: async (b) => {
      b.status = 'running'
      await stepBatch(b, client, store)
    },
  }
}

test('one free kinetic space supports ten builds with nine exact, approved vault moves', async () => {
  const { preview, actions, step, carried, vault, loadouts } = fixture()
  const { batch, previews } = await preview(Array.from({ length: 10 }, (_, i) => build(3 + i, 10 + i)))

  assert.equal(summary(batch).vaultMoveCount, 9)
  assert.equal(summary(batch).requiresVaultApproval, true)
  assert.deepEqual(previews[0].vaultMoves, [])
  assert.equal(previews[1].vaultMoves[0].itemId, '1')
  assert.equal(previews[1].vaultMoves[0].incoming, 'Gear 11')
  assert.deepEqual(previews[2].vaultMoves[0].savedSlots, [])
  assert.equal(previews[2].vaultMoves[0].itemId, '2')
  assert.deepEqual(previews[3].vaultMoves[0].savedSlots, [3])
  assert.deepEqual(actions, [])
  assert.equal(carried.length, 1)
  batch.vaultApproved = true

  for (let n = 0; n < 10; n++) {
    await step(batch)
    assert.equal(batch.index, n + 1, JSON.stringify(receipt(batch)))
    assert.equal(carried.length, 2)
    assert.ok(loadouts[n + 2].items.some((i) => i.itemInstanceId === String(n + 10)))
  }

  assert.equal(vault.length, 9)
  assert.equal(receipt(batch).vaulted.length, 9)
  assert.equal(actions.filter((s) => s.startsWith('vault')).length, 9)
  assert.equal(batch.status, 'completed')
})

test('start needs approval of the pinned moves, and a changed plan cannot run', async () => {
  const { client, preview, actions, step, db } = fixture(1)
  const { batch } = await preview([build(3, 10)])
  const storage = { get: async (k) => (k === 'buildQueue' ? structuredClone(batch) : undefined) }

  const runner = createBatchRunner(
    storage,
    '',
    (run) => run(),
    async () => true,
    async () => client,
  )

  const tools = queueTools(runner, 1, client, 'demo', true)

  await assert.rejects(tools.control(batch.id, 'start'), /approveVaultMoves/)
  batch.vaultApproved = true
  db.get(batch.entries[0].id).vaultMoves[0].itemId = '99'
  await step(batch)
  assert.equal(batch.status, 'blocked')
  assert.deepEqual(actions, [])
})

test('protect named items and gear required in later builds', async () => {
  const { preview, carried, item, actions } = fixture()

  carried.push(item(3))
  const builds = [build(3, 10), build(4, 2)]
  const { previews } = await preview(builds)

  assert.equal(previews[0].vaultMoves[0].itemId, '3')
  await assert.rejects(preview(builds, ['3']), PreviewBlocked)
  assert.deepEqual(actions, [])
})

test('a missing transfer response only polls, then resumes without another deposit', async () => {
  const { preview, client, actions, step } = fixture(1)
  const { batch } = await preview([build(3, 10)])

  batch.vaultApproved = true
  client.delay = true
  await step(batch)
  await step(batch)
  assert.equal(batch.entries[0].status, 'waiting')
  assert.deepEqual(actions, ['vault 2'])
  client.publish()
  await step(batch)
  assert.equal(batch.status, 'completed')
  assert.deepEqual(actions, ['vault 2', 'pull 10', 'save 3'])
  assert.equal(receipt(batch).vaulted[0].itemId, '2')
})

test('full vault, protected item and non-transferable carry return actionable preview failures', async () => {
  const full = fixture(1, 10)

  await assert.rejects(
    full.preview([build(3, 10)]),
    (e) => e instanceof PreviewBlocked && /Free 1 more vault/.test(e.details.problems[0].reason),
  )
  const { preview, carried, actions, client } = fixture(1)
  const direct = await equipBuild(client, member, '1', ['10'], true)

  assert.equal(direct.problems[0].suggestion.itemId, '2')
  await assert.rejects(preview([build(3, 10)], ['2']), (e) => e instanceof PreviewBlocked && /eligible/.test(e.details.problems[0].reason))
  carried[0].transferStatus = 2
  await assert.rejects(preview([build(3, 10)]), PreviewBlocked)
  assert.deepEqual([...actions, ...full.actions], [])
})

test('vault headroom includes a cross-character hop, and a free withdrawal can fund it', async () => {
  const { preview, actions, other, item, step, vault } = fixture(1, 12)

  other.push(item(30))
  vault.push(item(101, vaultBucket))
  await assert.rejects(preview([build(3, 30)]), (e) => e instanceof PreviewBlocked && /Cross-character/.test(e.details.problems[0].reason))
  const { batch } = await preview([build(3, 30, 101)])

  batch.vaultApproved = true
  await step(batch)
  assert.deepEqual(actions, ['pull 101', 'vault 2', 'vault 30', 'pull 30', 'save 3'])
  assert.equal(batch.status, 'completed')
})

test('lock and location changes prevent silent substitutions', async () => {
  for (const mode of ['lock', 'replace']) {
    const { preview, step, actions, carried, item } = fixture(1)
    const { batch } = await preview([build(3, 10)])

    batch.vaultApproved = true
    if (mode === 'lock') carried[0].state = 1
    else carried[0] = item(9)
    await step(batch)
    assert.equal(batch.status, 'blocked')
    assert.deepEqual(actions, [])
  }
})

test('queue control approves the displayed moves once and resumes with the same permission', async () => {
  const { client, preview, db, actions } = fixture(1)
  const { batch } = await preview([build(3, 10)])
  const rows = new Map([['buildQueue', batch]])

  for (const [id, value] of db) rows.set(`plan:1:${id}`, value)
  let alarm = null

  const storage = {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => rows.set(key, structuredClone(value)),
    delete: async (key) => {
      for (const k of Array.isArray(key) ? key : [key]) rows.delete(k)
    },
    list: async ({ prefix }) => new Map([...rows].filter(([key]) => key.startsWith(prefix))),
    transaction: async (fn) => fn(storage),
    getAlarm: async () => alarm,
    setAlarm: async (v) => {
      alarm = v
    },
  }

  const runner = createBatchRunner(
    storage,
    Buffer.alloc(32).toString('base64url'),
    (run) => run(),
    async () => true,
    async () => client,
  )

  const tools = queueTools(runner, 1, client, 'demo', true)
  const started = await tools.control(batch.id, 'start', undefined, true)

  assert.equal(started.requiresVaultApproval, false)
  assert.equal((await tools.control(batch.id, 'pause')).status, 'paused')
  assert.equal((await tools.control(batch.id, 'resume')).status, 'running')
  rows.get('buildQueue').next = 0
  await tickQueue(runner)
  assert.equal(rows.get('buildQueue').status, 'completed', rows.get('buildQueue').reason)
  assert.deepEqual(actions, ['vault 2', 'pull 10', 'save 3'])
  assert.equal((await tools.status(batch.id)).outcome.vaulted[0].itemId, '2')
})

test('a destination filled between execution and deposit cancels the move', async () => {
  const { client, preview, step, loadouts, item, actions } = fixture(1)
  const { batch } = await preview([build(3, 10)])

  batch.vaultApproved = true
  const request = client.request.bind(client)
  let reads = 0

  client.request = async (path, body) => {
    if (!body && ++reads === 2) loadouts[2].items = [item(30)]
    return request(path, body)
  }

  await step(batch)
  assert.equal(batch.status, 'blocked')
  assert.match(batch.reason, /Destination changed/)
  assert.deepEqual(actions, [])
})

const simulateRunner = (f, batch, resolve = async () => f.client) => {
  const rows = new Map([['buildQueue', structuredClone(batch)]])

  for (const [id, value] of f.db) rows.set(`plan:1:${id}`, value)
  let alarm = null

  const storage = {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => rows.set(key, structuredClone(value)),
    delete: async (key) => {
      for (const k of Array.isArray(key) ? key : [key]) rows.delete(k)
    },
    list: async ({ prefix }) => new Map([...rows].filter(([key]) => key.startsWith(prefix))),
    transaction: async (fn) => fn(storage),
    getAlarm: async () => alarm,
    setAlarm: async (v) => {
      alarm = v
    },
  }

  const reports = []

  const create = () =>
    createBatchRunner(
      storage,
      Buffer.alloc(32).toString('base64url'),
      (run) => run(),
      async () => true,
      resolve,
      (delta) => reports.push(delta),
    )

  const runner = create()
  const tools = queueTools(runner, 1, f.client, 'demo', true)

  const tick = async (restart = false) => {
    rows.get('buildQueue').next = 0
    await tickQueue(restart ? create() : runner)
    return tools.status()
  }

  return { rows, tools, tick, runner, reports, storage }
}

test('checking a running batch restores a lost alarm and leaves a stopped batch alone', async () => {
  const f = fixture(3)
  const { batch } = await f.preview([build(3, 10), build(4, 11)], ['2'])
  const { rows, tools, storage } = simulateRunner(f, batch)

  await tools.control(batch.id, 'start')
  const next = (rows.get('buildQueue').next = Date.now() + 60000)

  await storage.setAlarm(null)
  assert.equal((await tools.status(batch.id)).status, 'running')
  assert.equal(await storage.getAlarm(), next)
  await storage.setAlarm(5)
  await tools.status(batch.id)
  assert.equal(await storage.getAlarm(), 5)
  await storage.setAlarm(null)
  assert.equal((await tools.control(batch.id, 'start')).status, 'running')
  assert.equal(await storage.getAlarm(), next)
  assert.equal((await tools.control(batch.id, 'pause')).status, 'paused')
  await storage.setAlarm(null)
  await tools.status(batch.id)
  assert.equal(await storage.getAlarm(), null)
})

test('slot 3 confirmed, 1642 on slot 4 replans without silently moving anything', async () => {
  const f = fixture(3)
  const { batch } = await f.preview([build(3, 10), build(4, 11)], ['2'])
  const { tools, tick, runner } = simulateRunner(f, batch)

  await tools.control(batch.id, 'start')
  await tick()
  const send = f.client.request.bind(f.client)
  let refused = false

  f.client.request = async (path, body) => {
    if (!refused && body?.itemId === '11') {
      refused = true
      f.carried.push(f.item(30))
      throw new BungieRejection('DestinyNoRoomInDestination', 1642)
    }

    return send(path, body)
  }

  const waiting = await tick()

  assert.equal(waiting.status, 'running')
  assert.match(waiting.builds[1].reason, /1642/)
  const blocked = await tick(true)

  assert.equal(blocked.status, 'blocked')
  assert.deepEqual(blocked.outcome.confirmedSlots, [3])
  assert.deepEqual(blocked.outcome.outstandingSlots, [4])
  assert.equal(blocked.decision.slot, 4)
  assert.equal(blocked.decision.snapshotSent, false)
  assert.ok(blocked.decision.proposedMoves.length)
  assert.notEqual(blocked.decision.proposedMoves[0].itemId, '2')
  assert.deepEqual(f.actions, ['pull 10', 'save 3'])
  await assert.rejects(tools.control(batch.id, 'revise', 'wrong'), /superseded/)
  const next = await tools.control(batch.id, 'revise', blocked.decision.revision)

  assert.equal(next.status, 'preview')
  assert.deepEqual(next.previousConfirmed, [3])
  assert.equal(next.preview[0].slot, 4)
  // A newly reviewed collection includes making room. The original run stays blocked.
  assert.equal(next.requiresVaultApproval, false)
  await tools.control(next.batchId, 'start')
  const finished = await tick()

  assert.deepEqual(finished.outcome.confirmedSlots, [3, 4])
  await tickQueue(runner)
  assert.equal(f.actions.filter((a) => a === 'save 3').length, 1)
  assert.equal(f.actions.filter((a) => a === 'save 4').length, 1)
  assert.equal((await tools.task(blocked.decision.revision, false)).status, 'blocked')
})

test('1642 after an intermediate vault hop retries only the rejected withdrawal once', async () => {
  for (const repeated of [false, true]) {
    const f = fixture(2)

    f.other.push(f.item(70))
    const { batch } = await f.preview([build(4, 70)])
    const send = f.client.request.bind(f.client)
    let attempts = 0

    f.client.request = async (path, body) => {
      if (body?.transferToVault === false && (++attempts === 1 || repeated)) throw new BungieRejection('No space (1642)', 1642)
      return send(path, body)
    }

    await f.step(batch)
    assert.deepEqual(f.actions, ['vault 70'])
    await f.step(batch)
    assert.equal(batch.status, repeated ? 'blocked' : 'completed')
    assert.equal(attempts, 2)
    assert.equal(f.actions.filter((a) => a === 'vault 70').length, 1)
    assert.equal(f.actions.includes('save 4'), !repeated)
  }
})

test('a stopped decision can be revised, skipped, cancelled or retried with a new run ID', async () => {
  for (const action of ['skip', 'revise', 'cancel', 'resume']) {
    const f = fixture(4)
    const { batch } = await f.preview([build(4, 10), build(5, 11)])
    const { tools } = simulateRunner(f, batch)

    await tools.control(batch.id, 'start')
    const stopped = await tools.control(batch.id, 'pause')
    const { revision, choices } = stopped.decision

    assert.ok(choices.includes(action))
    const result = await tools.control(batch.id, action, revision, false, action === 'revise' ? build(4, 12) : undefined)

    if (action === 'cancel') assert.equal(result.status, 'cancelled')
    else if (action === 'resume') {
      assert.equal(result.status, 'running')
      assert.notEqual(result.outcome.run.id, revision)
      await assert.rejects(tools.control(batch.id, 'cancel', revision), /ended/)
    } else {
      assert.equal(result.status, 'preview')
      assert.notEqual(result.batchId, batch.id)
      assert.deepEqual(
        result.preview.map((p) => p.slot),
        action === 'skip' ? [5] : [4, 5],
      )
      if (action === 'revise') assert.ok(result.preview[0].gear.some((g) => g.itemId === '12'))
      await assert.rejects(tools.control(batch.id, 'resume'), /superseded/)
    }

    assert.deepEqual(f.actions, [])
  }
})

test('a matching direct snapshot while paused is verified without a second save', async () => {
  const f = fixture()
  const { batch } = await f.preview([build(3, 1)])
  const { rows, tools, tick } = simulateRunner(f, batch)

  await tools.control(batch.id, 'start')
  const paused = await tools.control(batch.id, 'pause')
  const op = rows.get(`plan:1:${batch.entries[0].id}`)

  f.loadouts[2] = { ...op.presets, items: structuredClone(f.equipped) }
  rows.set('plan:1:direct', {
    ...op,
    batchId: undefined,
    submittedAt: Date.now(),
    writes: { save: 'accepted' },
    savedItems: op.selection.itemIds,
    completed: true,
  })
  await tools.control(batch.id, 'resume', paused.decision.revision)
  const done = await tick(true)

  assert.equal(done.status, 'completed', done.reason)
  assert.deepEqual(done.outcome.confirmedSlots, [3])
  assert.deepEqual(f.actions, [])
})

test('ten total slots means one equipped and nine carried, before pulling Ace of Spades', async () => {
  for (const count of [8, 9]) {
    const f = fixture(9)

    for (let n = 1; n < count; n++) f.carried.push(f.item(30 + n))
    const { batch, previews } = await f.preview([build(4, 10)])

    assert.equal(previews[0].vaultMoves.length, count === 9 ? 1 : 0)
    assert.equal(
      previews[0].vaultMoves.some((m) => m.itemId === '1'),
      false,
    )
    batch.vaultApproved = true
    await f.step(batch)
    assert.equal(batch.status, 'completed', batch.reason)
    assert.equal(f.actions.indexOf('pull 10'), count === 9 ? 1 : 0)
    assert.equal(f.carried.length, 9)
  }
})

const duplicateCopies = () => {
  const f = fixture(2)
  const hash = 2461640837

  const a = '6917530000000000101',
    b = '6917530000000000102',
    c = '6917530000000000103'

  const copy = (id, bucket) => ({ ...f.item(id, bucket), itemHash: hash })

  f.vault.push(copy(a, vaultBucket), copy(c, vaultBucket))
  f.carried.push(copy(b, energy), f.item(104, energy))
  return { ...f, a, b, c }
}

test('slot 7 pulls and saves instance A even when B is carried and C is vaulted with the same hash', async () => {
  const { a, b, c, preview, step, actions, carried, vault, loadouts } = duplicateCopies()
  const { batch } = await preview([build(7, a)], [b])

  batch.vaultApproved = true
  await step(batch)
  assert.deepEqual(actions, ['vault 104', `pull ${a}`, 'save 7'])
  assert.ok(loadouts[6].items.some((i) => i.itemInstanceId === a))
  assert.ok(carried.some((i) => i.itemInstanceId === b))
  assert.ok(vault.some((i) => i.itemInstanceId === c))
  assert.deepEqual(receipt(batch).confirmedSlots, [7])
})

test('slot 7 sends the exact approved group before waiting once for a slow inventory replica', async () => {
  const f = duplicateCopies()
  const { a, b, c, client, preview, step, actions, carried, vault, loadouts } = f

  carried.push(f.item(3))
  const { batch } = await preview([build(7, 10, a)], [b, '2'])

  batch.vaultApproved = true
  const request = client.request.bind(client)
  const before = await request('profile')
  const now = Date.now()

  let lag = true,
    readsAfterWrite = 0,
    stamp = now + 60000

  client.request = async (path, body) => {
    if (body) return request(path, body)

    if (lag && actions.length) {
      readsAfterWrite++
      return { ...structuredClone(before), responseMintedTimestamp: new Date(now - 24000).toISOString() }
    }

    return { ...(await request(path)), responseMintedTimestamp: new Date(lag ? now : ++stamp).toISOString() }
  }

  await step(batch)
  assert.deepEqual(actions, ['vault 3', 'pull 10', 'vault 104', `pull ${a}`])
  assert.equal(readsAfterWrite, 1)
  assert.equal(batch.index, 0)
  assert.equal(batch.entries[0].status, 'waiting')
  assert.equal(batch.entries[0].lastProfile.mintedAt, new Date(now).toISOString())
  assert.equal(batch.entries[0].freshness.observed, new Date(now - 24000).toISOString())
  assert.equal(loadouts[6].items.length, 0)
  lag = false
  await step(batch)
  assert.deepEqual(actions, ['vault 3', 'pull 10', 'vault 104', `pull ${a}`, 'save 7'])
  assert.ok(carried.some((i) => i.itemInstanceId === b))
  assert.ok(vault.some((i) => i.itemInstanceId === c))
  assert.deepEqual(receipt(batch).confirmedSlots, [7])
})

test('a readback showing copy B rather than A never confirms or repeats the save', async () => {
  const { a, b, preview, client, step, actions, loadouts } = duplicateCopies()
  const { batch } = await preview([build(7, a)], [b])

  batch.vaultApproved = true
  const request = client.request.bind(client)
  let wrong = true

  client.request = async (path, body) => {
    const data = await request(path, body)

    if (!body && wrong && path.endsWith('components=200,206')) {
      const item = data.characterLoadouts.data[1].loadouts[6].items.find((i) => i.itemInstanceId === a)

      if (item) item.itemInstanceId = b
    }

    return data
  }

  await step(batch)
  assert.equal(batch.index, 0)
  assert.ok(loadouts[6].items.some((i) => i.itemInstanceId === a))
  wrong = false
  await step(batch)
  assert.deepEqual(receipt(batch).confirmedSlots, [7])
  assert.deepEqual(actions, ['vault 104', `pull ${a}`, 'save 7'])
})

test('six moves with duplicate copies share a single replication wait across a restart', async (t) => {
  const { playerReads, profileReaders } = await import('../../src/infrastructure/cache/playerReads.ts')
  const f = duplicateCopies()
  const { a, b, client, item, carried, equipped, vault, actions, store } = f

  carried.push(item(3))
  equipped.push(item(200, 953998645), item(300, 14239492))
  vault.push(item(201, vaultBucket), item(301, vaultBucket))
  const request = client.request.bind(client)
  const original = await request('profile')

  let reads = 0,
    expanded = 0,
    stamp = Date.now(),
    evidence

  const newConnection = () =>
    profileReaders(
      client,
      playerReads(),
      {
        update: async (_, fn) => (evidence = fn(evidence)),
      },
      'test',
    ).fresh

  client.request = async (path, body) => {
    if (body) return request(path, body)

    if (path.endsWith(',300')) expanded++
    else if (actions.length && path.includes('components=102,200,201')) {
      reads++
      return { ...structuredClone(original), responseMintedTimestamp: new Date(stamp - 75000).toISOString() }
    }

    stamp = Math.max(Date.now(), stamp + 1)
    return { ...(await request(path)), responseMintedTimestamp: new Date(stamp).toISOString() }
  }

  const { batch } = await previewBatch(newConnection(), member, '1', [build(7, 201, 301, 10, a)], 1, store, [b, '2'])

  batch.status = 'running'
  batch.vaultApproved = true
  await stepBatch(batch, newConnection(), store)
  const group = ['pull 201', 'pull 301', 'vault 3', 'pull 10', 'vault 104', `pull ${a}`]

  assert.deepEqual(actions, group)
  assert.equal(reads, 1)
  const entry = batch.entries[0]

  assert.equal(entry.timing.TransferItem.calls, 6)
  assert.equal(entry.timing.profile.staleReads, 1)
  assert.equal(entry.check.snapshotSent, false)
  assert.equal(Date.parse(entry.lastProfile.mintedAt), stamp)
  assert.equal(Date.parse(entry.freshness.observed), stamp - 75000)
  assert.equal(entry.status, 'waiting')
  const restarted = structuredClone(batch)

  await stepBatch(restarted, newConnection(), store)
  assert.equal(expanded, 1)
  assert.equal(reads, 1)
  assert.equal(restarted.status, 'completed', JSON.stringify(receipt(restarted)))
  assert.deepEqual(actions, [...group, 'save 7'])
  assert.deepEqual(receipt(restarted).confirmedSlots, [7])
  assert.equal(receipt(restarted).vaulted.length, 2)
  t.diagnostic('6 acknowledged transfers, 1 stale verification, 0 repeated transfers, 1 confirmed save')
})

const fullEnergyAfterPreview = async () => {
  const f = fixture(2)
  const def = f.client.definition.bind(f.client)

  f.client.definition = async (type, hash) => {
    const item = await def(type, hash)
    const name = { 101: "Salvager's Salvo", 102: 'Psi Aeterna IV' }[hash]

    return name ? { ...item, displayProperties: { name } } : item
  }

  f.vault.push(f.item(101, vaultBucket))
  f.carried.push(f.item(102, energy))
  const { batch } = await f.preview([build(7, 101)], ['103'])
  const runner = simulateRunner(f, batch)

  await runner.tools.control(batch.id, 'start')
  f.carried.push(f.item(103, energy))
  const blocked = await runner.tick()

  assert.equal(blocked.status, 'blocked')
  assert.deepEqual(f.actions, [])
  return { f, batch, blocked, ...runner }
}

test('new energy space requirement asks for the exact move and continues the same slot on approval', async () => {
  const { f, batch, blocked, tools, tick } = await fullEnergyAfterPreview()
  const { revision, question } = blocked.decision

  assert.match(question, /Psi Aeterna IV.*vault.*Salvager's Salvo/)
  assert.doesNotMatch(blocked.outcome.message, /preview|No slots saved|try again/i)
  assert.equal(blocked.requiresVaultApproval, true)
  assert.deepEqual(blocked.decision.vaultApproval, { batchId: batch.id, action: 'resume', revision, approveVaultMoves: true })
  await assert.rejects(tools.control(batch.id, 'resume', 'other', true), /superseded/)
  await assert.rejects(tools.control(batch.id, 'resume', undefined, true), /revision/)
  await tools.control(batch.id, 'resume', revision, true)
  const done = await tick(true)

  assert.deepEqual(done.outcome.confirmedSlots, [7])
  assert.deepEqual(f.actions, ['vault 102', 'pull 101', 'save 7'])
})

test('a plain retry never approves a new deposit, and a changed item is never substituted', async () => {
  const { f, batch, blocked, tools, tick } = await fullEnergyAfterPreview()

  await tools.control(batch.id, 'resume', blocked.decision.revision)
  const next = await tick()

  assert.equal(next.status, 'blocked')
  assert.deepEqual(f.actions, [])
  await tools.control(batch.id, 'resume', next.decision.revision, true)
  f.carried.splice(
    f.carried.findIndex((i) => i.itemInstanceId === '102'),
    1,
    f.item(104, energy),
  )
  assert.equal((await tick()).status, 'blocked')
  assert.deepEqual(f.actions, [])
})

test('the native prompt offers the exact vault change, and records approval without moving anything', async () => {
  const { handleMcp, revision } = await import('../../src/interfaces/mcp/mcpTasks.ts')

  for (const answer of ['Move and continue', 'Leave paused']) {
    const { f, batch, blocked, tools, tick } = await fullEnergyAfterPreview()
    const taskId = blocked.decision.revision

    const rpc = async (method, response) => {
      const request = new Request('https://example.org/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': method,
          'Mcp-Name': taskId,
          'Mcp-Protocol-Version': revision,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            taskId,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': revision,
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: { 'io.modelcontextprotocol/tasks': {} },
                elicitation: { form: {} },
              },
            },
            ...(response && { inputResponses: { [`queue-${taskId}`]: { action: 'accept', content: { next: response } } } }),
          },
        }),
      })

      const result = await handleMcp(request, tools, true, false, () => assert.fail())

      return result.json()
    }

    const prompt = (await rpc('tasks/get')).result.inputRequests[`queue-${taskId}`].params

    assert.deepEqual(prompt.requestedSchema.properties.next.enum, ['Leave paused', 'Move and continue'])
    assert.match(prompt.message, /slot 7.*energy inventory is full.*Psi Aeterna IV.*Salvager's Salvo/)
    assert.equal((await rpc('tasks/update', 'Try again')).error.code, -32602)
    assert.equal((await rpc('tasks/update', answer)).result.resultType, 'complete')
    const response = JSON.parse((await rpc('tasks/get')).result.result.content[0].text)

    assert.equal((await tools.status(batch.id)).status, 'blocked')
    assert.deepEqual(f.actions, [])

    if (answer === 'Leave paused') {
      assert.equal(response.requestedAction, 'defer')
      continue
    }

    assert.equal(response.requestedAction, 'approveVaultMoves')
    const approved = response.decision.vaultApproval

    await tools.control(approved.batchId, approved.action, approved.revision, approved.approveVaultMoves)
    assert.equal((await tick(true)).status, 'completed')
    assert.deepEqual(f.actions, ['vault 102', 'pull 101', 'save 7'])
  }
})

test('a new vault proposal accounts for all buckets and refuses an impossible swap', async () => {
  for (const max of [11, 12]) {
    const f = fixture(2, max)

    f.vault.push(f.item(101, vaultBucket))
    f.carried.push(f.item(102, energy))
    const { batch } = await f.preview([build(7, 10, 101)])
    const { tools, tick } = simulateRunner(f, batch)

    await tools.control(batch.id, 'start')
    f.carried.push(f.item(3), f.item(103, energy))
    const stopped = await tick()

    assert.equal(stopped.status, 'blocked')
    assert.deepEqual(f.actions, [])

    if (max === 11) {
      assert.equal(stopped.decision.vaultApproval, undefined)
      await assert.rejects(tools.control(batch.id, 'resume', stopped.decision.revision, true), /No matching vault proposal/)
      continue
    }

    assert.equal(stopped.decision.proposedMoves.length, 2)
    await tools.control(batch.id, 'resume', stopped.decision.revision, true)
    const done = await tick(true)

    assert.deepEqual(done.outcome.confirmedSlots, [7])
    assert.deepEqual(f.actions, ['vault 2', 'pull 10', 'vault 102', 'pull 101', 'save 7'])
  }
})

test('only the first terminal receipt emits metrics and reviewer sessions are excluded', async () => {
  for (const review of [true, false]) {
    const f = fixture(3)
    const { batch } = await f.preview([build(3, 10)], [])
    const { rows, tools, tick, reports } = simulateRunner(f, batch)

    if (review) rows.set('reviewExpires', Date.now() + 60000)
    await tools.control(batch.id, 'start')
    assert.equal((await tick()).status, 'completed')
    await tick(true)
    assert.equal(reports.length, review ? 0 : 1)
    if (!review) assert.equal(reports[0].runs.completed, 1)
  }
})

test('only a newer token for the running grant survives a restart, never a different grant or a downgrade', async () => {
  const f = fixture(3)
  const { batch } = await f.preview([build(3, 10)])
  const seen = []

  const { tools, runner, rows, tick } = simulateRunner(f, batch, async (token, since, verified) => {
    seen.push(token)
    verified?.(token === 'foreign' ? 'other' : 'original', { demo: 1, newer: 2, foreign: 3 }[token])
    return f.client
  })

  const { outcome } = await tools.control(batch.id, 'start')
  const access = () => rows.get('buildQueueAccess')

  await queueTools(runner, 1, f.client, 'foreign', true).status()
  assert.equal(access().expiresAt, 1)
  await queueTools(runner, 1, f.client, 'newer', false).status()
  assert.equal(access().expiresAt, 1)
  await queueTools(runner, 1, f.client, 'newer', true).task(outcome.run.id, false)
  await tools.status()
  assert.equal(access().expiresAt, 2)
  assert.equal(JSON.stringify(access()).includes('newer'), false)
  await tick(true)
  assert.equal(seen.at(-1), 'newer')
  assert.equal(access(), undefined)
})

const safeFixture = () => {
  const f = fixture()
  const request = f.client.request.bind(f.client)

  f.client.request = async (path, body) => {
    const data = await request(path, body)

    if (!body) data.characterLoadouts.data[2] = { loadouts: [] }
    return data
  }

  f.client.membership = async () => member
  return f
}

test('makeRoom handles an unplanned full inventory after approval and reports one exact move', async () => {
  const f = safeFixture()
  const { batch } = await f.preview([build(3, 10)])
  const { tools, tick } = simulateRunner(f, batch)
  const preview = await tools.preview(member, '1', [build(3, 10)])

  await tools.control(preview.batchId, 'start')
  f.carried.push({ ...f.item(3), state: 0, transferStatus: 0 })
  const result = await tick(true)

  assert.equal(result.status, 'completed', result.reason)
  assert.deepEqual(f.actions, ['vault 2', 'pull 10', 'save 3'])
  assert.deepEqual(
    result.outcome.vaulted.map((m) => m.itemId),
    ['2'],
  )
})

test('makeRoom protects future and excluded items and rechecks immediately before dispatch', async () => {
  for (const mode of ['future', 'keep', 'changed']) {
    const f = safeFixture()
    const builds = [build(3, 10)]

    if (mode === 'future') builds.push(build(4, 2))
    const { batch } = await f.preview(builds, mode === 'keep' ? ['2'] : [])

    batch.makeRoom = true
    const { tools, tick } = simulateRunner(f, batch)

    await tools.control(batch.id, 'start')
    f.carried.push({ ...f.item(3), transferStatus: 2 })
    Object.assign(f.carried[0], { state: 0, transferStatus: 0 })
    const request = f.client.request
    let reads = 0

    f.client.request = async (path, body) => {
      const v = await request(path, body)

      if (!body && mode === 'changed' && ++reads >= 2) v.characterInventories.data[1].items[0].state = 1
      return v
    }

    const result = await tick()

    assert.equal(result.status, 'blocked', `${mode} ${result.reason}`)
    assert.deepEqual(f.actions, [], mode)
  }
})

test('one direct withdrawal can make room only with scoped approval', async () => {
  const { transferOne } = await import('../../src/application/execution/direct.ts')
  const f = safeFixture()

  f.carried.push({ ...f.item(3), state: 0, transferStatus: 0 })
  f.carried[0].state = 1
  const args = { characterId: '1', itemId: '10', toVault: false }

  assert.equal((await transferOne(f.client, f.store, args)).status, 'blocked')
  assert.deepEqual(f.actions, [])
  const done = await transferOne(f.client, f.store, { ...args, makeRoom: true })

  assert.equal(done.vaulted.itemId, '3')
  assert.deepEqual(f.actions, ['vault 3', 'pull 10'])
})

test('a plain equip from the vault makes room automatically and prefers spare gear', async () => {
  const { equipCarried } = await import('../../src/application/execution/direct.ts')

  for (const mode of ['locked', 'saved', 'only option', 'space']) {
    const f = safeFixture()

    if (mode === 'locked') f.carried[0].state = 1
    if (mode === 'saved') f.loadouts[0].items = [f.item(2)]
    if (mode !== 'space') f.carried.push({ ...f.item(3), transferStatus: mode === 'only option' ? 2 : 0 })
    const result = await equipCarried(f.client, f.store, { characterId: '1', itemIds: ['10'] })

    assert.equal(result.success, true, JSON.stringify(result))
    assert.deepEqual(f.actions, mode === 'space' ? ['pull 10'] : [mode === 'only option' ? 'vault 2' : 'vault 3', 'pull 10'])
    assert.equal(f.equipped[0].itemInstanceId, '10')
  }
})

test('new queue starts with planned moves without a second vault approval', async () => {
  const f = safeFixture()

  f.carried.push(f.item(3))
  const { batch } = await f.preview([build(3, 10)])
  const { tools, tick } = simulateRunner(f, batch)
  const preview = await tools.preview(member, '1', [build(3, 10)], ['2'])

  assert.equal(preview.requiresVaultApproval, false)
  assert.equal(preview.vaultMoveCount, 1)
  await tools.control(preview.batchId, 'start')
  const result = await tick(true)

  assert.equal(result.status, 'completed', result.reason)
  assert.deepEqual(f.actions, ['vault 3', 'pull 10', 'save 3'])
})

test('a saved loadout stages vault swaps and then applies the saved slot once', async () => {
  const { equipSlot } = await import('../../src/application/execution/direct.ts')
  const f = safeFixture()

  f.carried.push(f.item(3))
  f.loadouts[0].items = [f.item(10)]
  const request = f.client.request

  f.client.request = async (path, body) => {
    if (path.endsWith('/EquipLoadout/')) {
      f.actions.push(`apply ${body.loadoutIndex}`)
      return request('/EquipItems/', { itemIds: ['10'] })
    }

    return request(path, body)
  }

  const done = await equipSlot(f.client, f.store, { characterId: '1', slot: 1 })

  assert.equal(done.equippedSlot, 1, JSON.stringify(done))
  assert.deepEqual(f.actions, ['vault 2', 'pull 10', 'apply 0'])
})

test('1642 triggers a fresh capacity check and an automatic swap without another decision', async () => {
  const f = safeFixture()
  const { batch } = await f.preview([build(4, 10)])
  const { tools, tick } = simulateRunner(f, batch)
  const plan = await tools.preview(member, '1', [build(4, 10)], ['2'])

  await tools.control(plan.batchId, 'start')
  const request = f.client.request
  let refused = false

  f.client.request = async (path, body) => {
    if (!refused && body?.itemId === '10') {
      refused = true
      f.carried.push(f.item(3))
      throw new BungieRejection('No room', 1642)
    }

    return request(path, body)
  }

  assert.equal((await tick()).status, 'running')
  const done = await tick(true)

  assert.equal(done.status, 'completed', done.reason)
  assert.deepEqual(f.actions, ['vault 3', 'pull 10', 'save 4'])
})
