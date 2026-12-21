import assert from 'node:assert/strict'
import { test } from 'node:test'

import { advanceQueue } from '../../src/application/queue/advanceQueue.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { summary } from '../../src/application/queue/receipt.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { BungieClient, BungieThrottle } from '../../src/infrastructure/bungie/bungie.ts'

const member = { membershipId: '123', membershipType: 3 }

const fixture = () => {
  const db = new Map()

  const store = {
    storePlan: async (id, value) => db.set(id, structuredClone(value)),
    getPlan: async (id) => structuredClone(db.get(id)),
    recentPlans: async () => [...db.values()],
  }

  const equipped = { itemInstanceId: '450', bucketHash: 3284755031, itemHash: 2849050827 }
  const loadouts = Array.from({ length: 20 }, () => ({ items: [], nameHash: 2166136261, iconHash: 0, colorHash: 0 }))
  const plugs = Array.from({ length: 11 }, (_, i) => ({ plugItemHash: i + 100, canInsert: true }))
  let active = 100
  const actions = []

  const client = new (class extends BungieClient {
    async loadoutPresets() {
      return { loadoutNameHashes: Array.from({ length: 20 }, (_, i) => i + 1), loadoutColorHashes: [30], loadoutIconHashes: [40] }
    }
    async definition() {
      return { itemType: 16, classType: 2, inventory: { bucketTypeHash: equipped.bucketHash } }
    }
    async request(path, body) {
      if (!body && path.includes('/Item/'))
        return {
          item: { data: equipped },
          sockets: { data: { sockets: [{ plugHash: active, isEnabled: true }] } },
          reusablePlugs: { data: { plugs: { 0: plugs } } },
        }
      if (!body)
        return structuredClone({
          characters: { data: { 1: { characterId: '1', classType: 2 } } },
          characterEquipment: { data: { 1: { items: [equipped] } } },
          characterInventories: { data: { 1: { items: [] } } },
          profileInventory: { data: { items: [] } },
          characterLoadouts: { data: { 1: { loadouts } } },
        })
      if (path.endsWith('InsertSocketPlugFree/')) {
        if (this.throttled) {
          this.throttled = false
          throw new BungieThrottle('Slow down', 3200)
        }

        active = body.plug.plugItemHash
        actions.push(['plug', active])
      } else if (path.endsWith('SnapshotLoadout/')) {
        actions.push(['save', body.loadoutIndex])
        const next = { ...body, items: [{ itemInstanceId: '450', plugItemHashes: this.omitPlugs ? undefined : [active] }] }

        if (this.delayed)
          this.publish = () => {
            loadouts[body.loadoutIndex] = next
          }
        else loadouts[body.loadoutIndex] = next
      } else throw Error('unexpected action')
    }
  })()

  const inputs = Array.from({ length: 10 }, (_, i) => ({
    itemIds: ['450'],
    sockets: [{ itemId: '450', socketIndex: 0, plugHash: 101 + i }],
    overwrite: false,
  }))

  const preview = async (builds = inputs) => previewBatch(client, member, '1', builds, 1000, store)

  return { client, store, actions, loadouts, preview, inputs }
}

test('ten approved loadouts run in sequence with unique slots and an independent write journal', async () => {
  const { client, store, actions, loadouts, preview } = fixture()
  const { batch, previews } = await preview()

  assert.equal(previews.length, 10)
  assert.deepEqual(actions, [])
  assert.equal(new Set(previews.map((p) => p.appearance.name)).size, 10)
  batch.status = 'running'

  for (let i = 0; i < 10; i++) {
    await stepBatch(batch, client, store)
    assert.equal(batch.index, i + 1, JSON.stringify(summary(batch)))
    assert.deepEqual(loadouts[i].items[0].plugItemHashes, [101 + i])
    assert.equal(batch.entries[i].timing.SnapshotLoadout.calls, 1)
    assert.equal(batch.entries[i].timing.InsertSocketPlugFree.calls, 1)
  }

  assert.equal(batch.status, 'completed')
  assert.equal(actions.length, 20)
})

test('retries a rejected throttle, waits on a delayed snapshot, never resends it', async () => {
  const { client, store, actions, preview } = fixture()
  const { batch } = await preview()

  batch.status = 'running'
  client.throttled = true
  const start = Date.now()

  await stepBatch(batch, client, store)
  assert.ok(batch.next >= start + 3200)
  assert.deepEqual(actions, [])
  client.delayed = true
  await stepBatch(batch, client, store)
  assert.equal(batch.index, 0)
  assert.equal(batch.entries[0].status, 'waiting')
  assert.deepEqual(actions, [
    ['plug', 101],
    ['save', 0],
  ])
  client.publish()
  await stepBatch(batch, client, store)
  assert.equal(batch.index, 1)
  assert.deepEqual(actions, [
    ['plug', 101],
    ['save', 0],
  ])
  assert.equal(batch.entries[0].timing.InsertSocketPlugFree.errors, 1)
})

test('rejects conflicting destinations, includes explicit slots and stops on destination drift', async () => {
  const { client, store, actions, loadouts, preview, inputs } = fixture()

  await assert.rejects(preview(inputs.map((b) => ({ ...b, slot: 6 }))), /different slot/)
  const { batch, previews } = await preview([inputs[0], { ...inputs[1], slot: 1 }])

  assert.deepEqual(
    previews.map((p) => p.slot),
    [2, 1],
  )
  loadouts[1].items = [{ itemInstanceId: '999' }]
  batch.status = 'running'
  await stepBatch(batch, client, store)
  assert.equal(batch.status, 'blocked')
  assert.deepEqual(actions, [])
})

test('ten delayed saves with throttling reconcile after restart without duplicate writes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { client, store, actions, preview } = fixture()
  const { batch } = await preview()

  batch.status = 'running'
  client.delayed = true
  const started = Date.now()

  for (let i = 0; i < 10; i++) {
    client.throttled = true
    await stepBatch(batch, client, store)
    assert.equal(batch.next - Date.now(), 3200)
    t.mock.timers.tick(3200)
    await stepBatch(batch, client, store)
    assert.equal(batch.index, i)
    assert.equal(batch.entries[i].check.snapshotSent, true)
    const restart = structuredClone(batch)

    t.mock.timers.tick(2000)
    await stepBatch(restart, client, store)
    assert.equal(restart.index, i)
    client.publish()
    t.mock.timers.tick(2000)
    await stepBatch(batch, client, store)
    assert.equal(batch.index, i + 1)
  }

  assert.equal(batch.status, 'completed')
  assert.deepEqual(
    actions.filter((a) => a[0] === 'save').map((a) => a[1]),
    Array.from({ length: 10 }, (_, i) => i),
  )
  assert.equal(actions.length, 20)
  assert.equal(Date.now() - started, 72000)
  t.diagnostic('10 throttles, 10 delayed saves and 10 redeliveries in 72 simulated seconds, 10 snapshot writes')
})

test('native tasks preserve blocked, paused and cancelled queue outcomes', async () => {
  const { handleMcp, revision } = await import('../../src/interfaces/mcp/mcpTasks.ts')
  const taskId = crypto.randomUUID()

  for (const status of ['blocked', 'paused', 'cancelled']) {
    const request = new Request('https://example.org/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Method': 'tasks/get',
        'Mcp-Name': taskId,
        'Mcp-Protocol-Version': revision,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tasks/get',
        params: {
          taskId,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': revision,
            'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
          },
        },
      }),
    })

    const outcome = {
      status,
      confirmedSlots: [3],
      outstandingSlots: [4],
      message: `Queue ${status}`,
      run: { id: taskId, created: 1, updated: 2 },
      expiresAt: 3000,
    }

    const response = await handleMcp(request, { task: async () => outcome }, true, false, () => assert.fail())
    const { result } = await response.json()

    assert.equal(result.status, status === 'cancelled' ? 'cancelled' : 'completed')
    assert.equal(result.error, undefined)

    if (status !== 'cancelled') {
      assert.equal(result.result.isError, false)
      assert.deepEqual(JSON.parse(result.result.content[0].text), outcome)
    }
  }
})

test('stale profile results and transport failures have separate counters and a finite retry budget', async () => {
  const { PendingProfile } = await import('../../src/domain/game.ts')
  const { client, store, actions, preview } = fixture()
  const { batch } = await preview()

  batch.status = 'running'

  client.profile = async () => {
    throw new PendingProfile('Old gear', { observed: '2026-12-16T23:46:51Z' })
  }

  await stepBatch(batch, client, store)
  const entry = batch.entries[0]

  assert.equal(entry.timing.profile.errors, 0)
  assert.equal(entry.timing.profile.staleReads, 1)
  assert.equal(entry.lastProfile.mintedAt, '2026-12-16T23:46:51Z')

  client.profile = async () => {
    throw Error('Bungie returned 503')
  }

  for (let n = 1; n <= 3; n++) {
    await stepBatch(batch, client, store)
    assert.equal(entry.profileFailure.consecutive, n)
    assert.equal(entry.timing.profile.errors, n)
    assert.equal(batch.status, n < 3 ? 'running' : 'blocked')
  }

  assert.match(batch.reason, /503/)
  assert.deepEqual(actions, [])
})

test('incomplete Bungie responses do not advance the equipment check', async () => {
  const { client, store, actions, preview } = fixture()
  const { batch } = await preview()

  batch.status = 'running'
  client.profile = async () => ({ characterEquipment: { data: {} } })
  for (let n = 0; n < 3; n++) await stepBatch(batch, client, store)
  assert.equal(batch.status, 'blocked')
  assert.match(batch.reason, /omitted profile components 102, 201, 206/)
  assert.equal(batch.entries[0].lastProfile, undefined)
  assert.deepEqual(actions, [])
})

test('background checks use the saved slot after a shared item changes again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { client, store, actions, preview, inputs, loadouts } = fixture()
  const { batch } = await preview(inputs.slice(0, 2))

  batch.started = Date.now()
  client.omitPlugs = true
  batch.status = 'running'
  await advanceQueue(batch, client, store)
  assert.equal(batch.index, 1)
  assert.deepEqual(summary(batch).outcome.unverifiedSlots, [1])
  client.omitPlugs = false
  await advanceQueue(batch, client, store)
  assert.equal(batch.status, 'running')
  assert.equal(batch.index, 2)
  loadouts[0].items[0].plugItemHashes = [101]
  t.mock.timers.tick(2000)
  const restart = structuredClone(batch)

  await advanceQueue(restart, client, store)
  await advanceQueue(restart, client, store)
  assert.equal(restart.status, 'completed')
  assert.deepEqual(summary(restart).outcome.unverifiedSlots, [])
  assert.equal(actions.filter((a) => a[0] === 'save').length, 2)
})

test('a missing saved plug stays unverified after bounded reads, never resubmitted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { client, store, actions, preview, inputs } = fixture()
  const { batch } = await preview(inputs.slice(0, 1))

  batch.started = Date.now()
  client.omitPlugs = true
  batch.status = 'running'

  for (let i = 0; i < 6; i++) {
    await advanceQueue(batch, client, store)
    t.mock.timers.tick(10000)
  }

  assert.equal(batch.status, 'completed')
  assert.equal(batch.entries[0].detailChecks, 3)
  assert.equal(summary(batch).outcome.detailStatus, 'unverified')
  assert.match(summary(batch).outcome.message, /unverified/)
  assert.deepEqual(actions, [
    ['plug', 101],
    ['save', 0],
  ])
})

test('a later confirmed conflict pauses before the next mutation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { client, store, actions, preview, inputs, loadouts } = fixture()
  const { batch } = await preview(inputs.slice(0, 2))

  batch.started = Date.now()
  client.omitPlugs = true
  batch.status = 'running'
  await advanceQueue(batch, client, store)
  t.mock.timers.tick(2100)
  loadouts[0].items[0].plugItemHashes = [102]
  const request = client.profile.bind(client)

  client.profile = async (...args) => ({ ...(await request(...args)), responseMintedTimestamp: new Date().toISOString() })
  await advanceQueue(batch, client, store)
  assert.equal(batch.status, 'paused')
  assert.equal(summary(batch).decision.slot, 1)
  assert.deepEqual(actions, [
    ['plug', 101],
    ['save', 0],
  ])
})

test('lost acknowledgement cannot confirm an unchanged overwrite or reuse one plug twice', async () => {
  const { savedEvidence } = await import('../../src/application/execution/loadouts.ts')
  const row = { items: [{ itemInstanceId: '1', plugItemHashes: [42] }] }
  const profile = { characters: { data: { 1: {} } }, characterLoadouts: { data: { 1: { loadouts: [row] } } } }

  const op = {
    savedItems: ['1'],
    selection: { characterId: '1', slot: 1, sockets: [0, 1].map((socketIndex) => ({ itemId: '1', socketIndex, plugHash: 42 })) },
    writes: { save: 'sent' },
    beforeSnapshot: JSON.stringify(row),
  }

  assert.match(savedEvidence(op, profile).uncertain, /unchanged/)
  op.writes.save = 'accepted'
  assert.match(savedEvidence(op, profile).conflict, /plugs/)
  row.items[0].plugItemHashes.push(42)
  assert.equal(savedEvidence(op, profile).readback.confirmedPlugs, 2)
})
