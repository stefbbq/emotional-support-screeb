import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'

import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { openJournal } from '../../src/application/execution/operations.ts'
import { writeBuildSockets } from '../../src/application/execution/changeSockets.ts'
import { BungieRejection, BungieThrottle } from '../../src/domain/game.ts'
import { account, member } from '../support/account.mjs'
import { simulator } from '../support/bungie.mjs'

// Synthetic copy counts, transfers and plug counts. No live account or write credentials.
const volcano = () => {
  const data = account()
  const { state, add, details, definitions } = data

  state.characters[2] = { characterId: '2', classType: 2, light: 480 }
  state.carried[2] = []
  state.worn[2] = []
  state.slots[2] = structuredClone(state.slots[1])
  for (let i = 0; i < 9; i++) add(i, state.worn[2], 40000 + i, i < 3 ? 3 : 2)
  const itemIds = state.worn[1].map((r, i) => (i < 6 ? add(i, i < 2 ? state.carried[2] : state.vault, 50000 + i) : r.itemInstanceId))

  definitions.get(state.worn[1][0].itemHash).inventory.tierTypeName = 'Exotic'
  definitions.get(50001).inventory.tierTypeName = 'Exotic'
  const sockets = []

  for (const [i, itemId] of itemIds.entries()) {
    const count = [1, 0, 2, 6, 6, 6, 5, 6, 4][i]

    state.plugs[itemId] = []
    const plugs = (details[itemId].reusablePlugs.data.plugs = {})

    for (let j = 0; j < count + Number(i < 7); j++) {
      const from = 800000 + i * 100 + j
      const plugHash = j < count ? from + 50 : from

      state.plugs[itemId].push(from)
      plugs[j] = [from, plugHash].map((plugItemHash) => ({
        plugItemHash,
        canInsert: true,
      }))
      sockets.push({ itemId, socketIndex: j, plugHash })
    }
  }

  return { data, build: { itemIds, sockets, slot: 3, overwrite: false } }
}

// Let all ready promises settle before advancing to the next simulated response.
// Advancing Date inside each request would add the latencies of overlapping calls.
const clock = (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-12-10T00:00:00Z'),
  })
  const events = []
  const tick = (ms) => t.mock.timers.tick(ms)

  t.mock.method(globalThis, 'setTimeout', (fn, ms) => events.push({ fn, at: Date.now() + ms }))

  const drive = async (promise) => {
    let done = false

    const result = promise.finally(() => {
      done = true
    })

    result.catch(() => {})

    while (!done) {
      await flush()
      if (done) break
      const next = events.sort((a, b) => a.at - b.at).shift()

      assert.ok(next, 'stalled virtual clock')
      tick(Math.max(0, next.at - Date.now()))
      next.fn()
    }

    return result
  }

  return { tick, drive }
}

const replay = async ({ tick, drive }, seed, serialSockets, lost = false, maxLag = 3000) => {
  const { data, build } = volcano()
  const sim = simulator(data, seed, tick, { maxLag, returnItem: true, faults: lost ? ['lost:InsertSocketPlugFree'] : [] })
  const db = new Map()

  const store = {
    getPlan: async (id) => structuredClone(db.get(id)),
    storePlan: async (id, op) => db.set(id, structuredClone(op)),
  }

  const { batch } = await drive(previewBatch(sim.connect(), member, '1', [build], 1, store))
  const entry = batch.entries[0]

  db.get(entry.id).serialSockets = serialSockets
  batch.started = Date.now()
  batch.status = 'running'
  batch.vaultApproved = true
  const request = sim.base.request
  const active = new Set()
  let peak = 0

  sim.base.request = async (path, body) => {
    const ms = body.plug ? 2600 + ((seed * 137 + body.plug.socketIndex * 83) % 600) : body.itemIds ? 640 : body.itemId ? 290 : 65

    if (body.plug) {
      assert.ok(!active.has(body.itemId))
      active.add(body.itemId)
      peak = Math.max(peak, active.size)
    }

    await new Promise((resolve) => setTimeout(resolve, ms))

    try {
      return await request(path, body)
    } finally {
      active.delete(body.itemId)
    }
  }

  for (const key of ['profile', 'item']) {
    const read = sim.base[key]

    sim.base[key] = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 470))
      return read(...args)
    }
  }

  for (let n = 0; n < 100 && batch.status === 'running'; n++) {
    tick(Math.max(0, batch.next - Date.now()))
    await drive(stepBatch(batch, sim.connect(), store))
  }

  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(peak, serialSockets ? 1 : 2)
  assert.equal(entry.verifiedPlugs, 43)

  if (lost) {
    assert.equal(entry.socketErrors.length, 1)
    assert.equal(entry.socketErrors[0].outcome, 'recovered')
    assert.match(entry.socketErrors[0].error, /Connection dropped/)
    assert.ok(entry.waitLog.some((row) => row.stage === 'sockets' && row.elapsedMs >= row.scheduledMs))
    assert.equal(db.get(entry.id).serialSockets, true)
  }

  for (const [action, count] of Object.entries({
    TransferItem: 8,
    EquipItems: 2,
    InsertSocketPlugFree: 36,
    SnapshotLoadout: 1,
  }))
    assert.equal(sim.commits.filter((c) => c.action === action).length, count, action)
  for (const c of build.sockets)
    assert.equal(data.state.slots[1][2].items.find((i) => i.itemInstanceId === c.itemId).plugItemHashes[c.socketIndex], c.plugHash)
  return Date.now() - batch.started
}

test('Volcano replay compares serial and controlled writes under synthetic lag', async (t) => {
  const time = clock(t)
  const count = Number(process.env.SCREEB_VOLCANO_RUNS ?? 3)
  const maxLag = Number(process.env.SCREEB_VOLCANO_LAG_MS ?? 3000)

  assert.ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(maxLag) && maxLag >= 0)

  for (const serial of [true, false]) {
    const samples = []

    for (let i = 1; i <= count; i++) samples.push(await replay(time, i, serial, false, maxLag))
    samples.sort((a, b) => a - b)
    const quantile = (p) => samples[Math.ceil(count * p) - 1]

    t.diagnostic(
      JSON.stringify({
        serial,
        maxLag,
        count,
        p50: quantile(0.5),
        p90: quantile(0.9),
        p95: quantile(0.95),
        under120: samples.filter((ms) => ms < 120000).length,
      }),
    )
    if (!serial && maxLag <= 3000) assert.ok(quantile(0.9) < 120000)
  }
})

test('parallel sockets preserve intent and drain outstanding replies on loss, cancellation, throttle and refusal', async (t) => {
  const { drive } = clock(t)

  for (const mode of ['reverse', 'lost', 'cancel', 'throttle', 'refusal']) {
    const calls = [],
      replies = []

    let durable,
      writing = false

    const storage = {
      beforeWrite: async () => {
        if (mode === 'cancel' && calls.length) throw Error('cancelled')
      },
      storePlan: async (_, op) => {
        assert.equal(writing, false)
        writing = true
        await new Promise((resolve) => setTimeout(resolve, 15))
        durable = structuredClone(op)
        writing = false
      },
    }

    const journal = openJournal('run', { batchId: 'batch', expiresAt: Date.now() + 60000, writes: {} }, storage)

    const client = {
      request: async (_, body) => {
        const { itemId, plug } = body
        const key = 'socket:' + itemId + ':' + plug.socketIndex

        assert.equal(durable.writes[key], 'sent')
        calls.push({ key, at: Date.now() })
        await new Promise((resolve) => setTimeout(resolve, itemId === '1' ? 2200 : 100))
        replies.push(key)

        if (itemId === '2') {
          if (mode === 'lost') throw Error('lost reply')
          if (mode === 'throttle') throw new BungieThrottle('throttled', 3000)
          if (mode === 'refusal') throw new BungieRejection('rejected', 1655)
        }

        return {}
      },
    }

    const plan = ['1', '1', '2', '3'].map((itemId, socketIndex) => ({ itemId, socketIndex, plugHash: 700 }))
    const result = await drive(writeBuildSockets(client, member, '1', plan, 20, Infinity, journal))

    assert.equal(result.complete, mode === 'reverse')
    assert.equal(replies.length, calls.length)
    assert.equal(durable.writes['socket:1:0'], 'accepted')
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 550)

    if (mode === 'reverse') {
      assert.equal(replies[0], 'socket:2:2')
      assert.equal(calls.length, 4)
      assert.ok(calls.at(-1).at - calls[0].at >= 2200)
      assert.deepEqual(Object.values(durable.writes), Array(4).fill('accepted'))
    } else if (mode === 'cancel') assert.equal(calls.length, 1)
    else {
      assert.equal(calls.length, 2)
      assert.equal(durable.serialSockets, true)
      assert.equal(durable.socketErrors[0].key, 'socket:2:2')
      assert.equal(durable.writes['socket:2:2'], mode === 'lost' ? 'sent' : undefined)
      if (mode === 'throttle') assert.equal(durable.retryAfterMs, 3000)
      if (mode === 'refusal') assert.equal(durable.socketErrors[0].code, 1655)
    }
  }
})

test('a committed insert with a lost reply reconciles once, keeps its error and resumes serially', async (t) => {
  await replay(clock(t), 1, false, true)
})

test('a late socket acknowledgement cannot lower the freshness timestamp', async () => {
  const { playerReads, profileReaders } = await import('../../src/infrastructure/cache/playerReads.ts')
  const { actions } = await import('../../src/domain/actions.ts')
  const first = Promise.withResolvers()
  let now = 1000
  let evidence

  const base = {
    membership: async () => member,
    request: async (_, body) => (body.itemId === '1' ? first.promise : 1),
  }

  const store = { update: async (_, reduce) => (evidence = reduce(evidence)) }
  const { fresh } = profileReaders(base, playerReads(), store, 'demo', () => now)

  await fresh.membership()
  const slow = fresh.request(actions.insertPlug, { itemId: '1' })

  now = 2000
  await fresh.request(actions.insertPlug, { itemId: '2' })
  first.resolve(1)
  await slow
  assert.equal(evidence.changedAt.sockets, 2000)
})
