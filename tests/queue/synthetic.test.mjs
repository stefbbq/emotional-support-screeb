import test from 'node:test'
import assert from 'node:assert/strict'

import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { account, buckets, gridAccount, member } from '../support/account.mjs'
import { energyReport } from '../../src/application/planning/energy.ts'
import { simulator } from '../support/bungie.mjs'

const fakeTime = (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') })
  const tick = (ms) => t.mock.timers.tick(ms)

  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    tick(ms)
    fn()
  })
  return tick
}

const scenario = (tick, data, seed, options) => {
  const sim = simulator(data, seed, tick, options)
  const db = new Map()
  let serial = 0

  const store = {
    getPlan: async (id) => structuredClone(db.get(id)),
    storePlan: async (id, v) => db.set(id, structuredClone(v)),
    recentPlans: async () => structuredClone([...db.values()]),
  }

  const run = async (first, count, afterApproval) => {
    const builds = Array.from({ length: count }, (_, i) => data.build(i + first))

    let { batch } = await previewBatch(
      sim.connect(),
      member,
      '1',
      builds.slice(0, 10),
      1,
      store,
      [],
      { now: Date.now, id: () => String(++serial) },
      builds.slice(10),
    )

    const outgoingBefore = sim.commits.filter(
      (c) => c.action === 'TransferItem' && c.body.transferToVault && c.body.characterId === '1',
    ).length

    const approvals = batch.entries.map((e) => db.get(e.id))

    // Match the queue's start control, which exchanges the preview window for the approved runtime.
    batch.started = Date.now()
    batch.expires = batch.started + 3600000
    for (const op of approvals) op.expiresAt = batch.expires
    batch.status = 'running'
    batch.vaultApproved = true
    afterApproval?.(sim)

    for (let step = 0; step < 100 * count && batch.status === 'running'; step++) {
      tick(Math.max(1, batch.next - Date.now()))
      await stepBatch(batch, sim.connect(), store)
      batch = structuredClone(batch)
    }

    if (afterApproval) return batch
    assert.equal(
      batch.status,
      'completed',
      JSON.stringify({ reason: batch.reason, index: batch.index, events: sim.events, actions: sim.commits.slice(-8).map((c) => c.action) }),
    )

    for (const { slot, itemIds, sockets } of builds) {
      const saved = data.state.slots['1'][slot - 1].items

      assert.equal(saved.length, 9)
      for (const id of itemIds)
        assert.ok(
          saved.some((i) => i.itemInstanceId === id),
          `Wrong copy saved in slot ${slot}`,
        )
      for (const s of sockets) assert.equal(saved.find((i) => i.itemInstanceId === s.itemId).plugItemHashes[s.socketIndex], s.plugHash)
      assert.equal(sim.commits.filter((c) => c.action === 'SnapshotLoadout' && c.body.loadoutIndex === slot - 1).length, 1)
    }

    const outgoing = sim.commits.filter((c) => c.action === 'TransferItem' && c.body.transferToVault && c.body.characterId === '1')
    const planned = approvals.flatMap((op) => op.vaultMoves ?? []).map((m) => m.itemId)

    assert.deepEqual(
      outgoing
        .slice(outgoingBefore)
        .map((c) => c.body.itemId)
        .sort(),
      planned.sort(),
    )
    sim.checkFaults()
    return batch
  }

  return { run, sim, store }
}

const seeds = Number(process.env.SCREEB_SEEDS ?? 32),
  start = Number(process.env.SCREEB_SEED ?? 1)

assert.ok(Number.isSafeInteger(seeds) && seeds > 0 && Number.isSafeInteger(start) && start > 0)
test(`seeded queue restarts, lag and dropped acknowledgements (${seeds} scenarios)`, async (t) => {
  const tick = fakeTime(t)

  for (let seed = start; seed < start + seeds; seed++) {
    const faults = ['TransferItem', 'EquipItems', 'InsertSocketPlugFree', 'SnapshotLoadout', ''][seed % 5]

    const events = [
      ...(faults ? [`lost:${faults}`] : []),
      ...(seed % 2 ? ['throttle'] : []),
      ...(seed % 3 ? ['read-error'] : []),
      ...(seed % 4 ? ['regress'] : []),
      ...(seed % 3 === 0 && faults !== 'EquipItems' ? ['partial'] : []),
    ]

    try {
      const { run, sim } = scenario(tick, account(), seed, { faults: events })

      await run(1, 1)
      for (const action of ['TransferItem', 'InsertSocketPlugFree', 'EquipItems'])
        assert.equal(
          sim.commits.filter((c) => c.action === action).length,
          action === 'EquipItems' && events.includes('partial') ? 2 : 1,
          action,
        )
      if (events.includes('partial')) assert.equal(sim.commits.filter((c) => c.action === 'EquipItems')[1].body.itemIds.length, 1)
    } catch (e) {
      throw Error(`SCREEB_SEED=${seed} SCREEB_SEEDS=1 ${e.message}`, { cause: e })
    }
  }
})

test('external inventory fill after approval requires a new decision before any write', async (t) => {
  const tick = fakeTime(t),
    data = account()

  const { run, sim } = scenario(tick, data, 101, {})

  const b = await run(1, 1, (s) => {
    s.external((x) => {
      for (let i = 0; i < 9; i++) data.add(0, x.carried['1'])
    })
    tick(10000)
  })

  assert.equal(b.status, 'blocked')
  assert.equal(sim.commits.length, 0)
  assert.ok(b.entries[0].proposedMoves?.length)
})

test('veteran with a partial grid, duplicate rolls, full bags and near-full vault saves two ten-build collections', async (t) => {
  const tick = fakeTime(t),
    data = account({ veteran: true, full: true, occupied: [1, 2, 16] })

  assert.equal(data.state.vault.length, 1297)
  assert.equal(data.state.carried['1'].filter((i) => i.bucketHash === buckets[0]).length, 9)
  assert.ok(new Set(data.targets.map((id) => data.state.plugs[id][0])).size > 1)
  const armor = data.state.carried['1'].filter((i) => i.bucketHash === buckets[3])
  const generations = new Set()

  for (const { itemInstanceId: id } of armor) {
    const info = energyReport(data.details[id].instance.data.energy, [{ plugHash: data.state.plugs[id][0] }], [{ cost: 11, delta: 11 }])

    assert.equal(info.shortBy, 1)
    generations.add(info.generation)
  }

  assert.deepEqual(generations, new Set(['Armor 2.0', 'Armor 3.0']))
  const { run, sim } = scenario(tick, data, 421, { faults: ['partial', 'regress', 'throttle', 'lost:SnapshotLoadout'] })

  await run(1, 10)
  const saved = structuredClone(data.state.slots['1'].slice(0, 10))

  tick(10000)
  await run(11, 10)
  assert.deepEqual(data.state.slots['1'].slice(0, 10), saved)
  assert.equal(sim.commits.filter((c) => c.action === 'SnapshotLoadout').length, 20)
})

test('a locked subclass choice is rejected during preview without mutating equipment', async (t) => {
  const tick = fakeTime(t),
    data = account(),
    { sim } = scenario(tick, data, 9, {})

  const build = data.build(1)

  build.sockets[0].plugHash = 502
  await assert.rejects(previewBatch(sim.connect(), member, '1', [build], 1, { recentPlans: async () => [] }), (e) =>
    /locked|unavailable|insert|disabled|selectable|unlocked/i.test(e.message + JSON.stringify(e)),
  )
  assert.equal(sim.commits.length, 0)
})

test('extended save replica lag pauses, then reconciles on resume without repeating the save', async (t) => {
  const tick = fakeTime(t),
    data = account()

  const { run, sim, store } = scenario(tick, data, 3001, { maxLag: 0 })

  // All complete readback views lag, including the equipment cross-checks.
  for (const key of ['200,206', '200,206,205', '200,206,205,300', '200,206,205,305']) sim.replicas.set(`profile:${key}`, 360000)
  const batch = await run(1, 1, () => {})

  assert.equal(batch.status, 'paused')
  assert.ok(batch.entries[0].writes.save)
  assert.equal(batch.index, 0)
  tick(370000)
  batch.status = 'running'
  const op = await store.getPlan(batch.entries[0].id)

  op.reconcileDirect = true
  await store.storePlan(batch.entries[0].id, op)
  await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed')
  assert.equal(sim.commits.filter((c) => c.action === 'SnapshotLoadout').length, 1)
})

test('a 140-second old readback recovers automatically without repeating the snapshot', async (t) => {
  const tick = fakeTime(t),
    data = account()

  const { run, sim } = scenario(tick, data, 3001, { maxLag: 0 })

  for (const key of ['200,206', '200,206,205', '200,206,205,300', '200,206,205,305']) sim.replicas.set(`profile:${key}`, 140000)
  const batch = await run(1, 1, () => {})

  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(batch.index, 1)
  assert.equal(sim.commits.filter((c) => c.action === 'SnapshotLoadout').length, 1)
})

test('one approval covers two ten-build batches, 420 socket changes, replica drift and dropped acknowledgements', async (t) => {
  const tick = fakeTime(t),
    times = []

  const grids = Number(process.env.SCREEB_GRIDS ?? 2)

  let calls = 0,
    stale = 0

  for (let seed = start; seed < start + grids; seed++) {
    const data = gridAccount()

    const { run, sim } = scenario(tick, data, seed, {
      maxLag: 5000,
      socketMs: 2600,
      historyLimit: 96,
      splitItems: true,
      returnItem: true,
      faults: ['regress', 'throttle', `lost:${['SnapshotLoadout', 'InsertSocketPlugFree', 'TransferItem', 'EquipItems'][seed % 4]}`],
    })

    const batch = await run(1, 20).catch((e) => {
      throw Error(`Grid seed ${seed} ${e.message}`, { cause: e })
    })

    assert.equal(batch.secondBatchAt, 10)
    assert.ok(batch.finished - batch.started < 3600000)
    assert.equal(sim.commits.filter((c) => c.action === 'InsertSocketPlugFree').length, 420)

    for (const e of batch.entries) {
      times.push(e.ended - e.started)
      stale += e.timing.profile.staleReads ?? 0
      calls += Object.entries(e.timing).reduce((n, [k, v]) => n + (['execution', 'backoff'].includes(k) ? 0 : v.calls), 0)
    }
  }

  const p95 = times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]

  t.diagnostic(`Grid ${JSON.stringify({ grids, slots: times.length, p95, calls, stale })}`)
  assert.ok(p95 < 90000, `Slow grid ${p95}`)
})

const nightstalker = (tick) => {
  const data = account()
  const id = data.sub

  data.definitions.get(data.state.worn['1'][8].itemHash).displayProperties.name = 'Nightstalker'

  const vanishing = 187655373,
    stylish = 187655374

  data.state.plugs[id] = [500, 501, 502, 503, 504, vanishing, 187655375]
  const choices = data.details[id].reusablePlugs.data.plugs

  choices[5] = [{ plugItemHash: vanishing, canInsert: false }]
  choices[6] = [{ plugItemHash: stylish, canInsert: true }]
  data.build = (slot) => ({
    slot,
    overwrite: false,
    itemIds: [id],
    sockets: [
      { itemId: id, socketIndex: 5, plugHash: vanishing },
      { itemId: id, socketIndex: 6, plugHash: stylish },
    ],
  })
  return { ...scenario(tick, data, 42, { maxLag: 0 }), id, stylish }
}

test('slot 10 keeps Vanishing Step when the item read lags the equipped subclass after approval', async (t) => {
  const { sim, run, id, stylish } = nightstalker(fakeTime(t))
  let stale = 0

  const batch = await run(10, 1, () => {
    const item = sim.base.item

    sim.base.item = async (...args) => {
      const row = await item(...args)

      if (args[1] === id) {
        stale++
        row.sockets.data.sockets[5].plugHash = 187655372
      }

      return row
    }
  })

  assert.ok(stale)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.deepEqual(
    sim.commits.map((c) => c.action),
    ['InsertSocketPlugFree', 'SnapshotLoadout'],
  )
  assert.equal(sim.commits[0].body.plug.socketIndex, 6)
  assert.equal(sim.commits[0].body.plug.plugItemHash, stylish)
})

test('slot 10 refuses a real subclass change after approval even if another socket has Vanishing Step', async (t) => {
  const { sim, run, id } = nightstalker(fakeTime(t))

  const batch = await run(10, 1, () =>
    sim.external((state) => {
      state.plugs[id][5] = 187655372
      state.plugs[id][6] = 187655373
    }),
  )

  assert.equal(batch.status, 'blocked')
  assert.match(batch.reason, /Vanishing Step changed in socket 5/)
  assert.deepEqual(sim.commits, [])
})

test('slot 10 verifies the unchanged aspect again after inserting Stylish Executioner', async (t) => {
  const { sim, run, id } = nightstalker(fakeTime(t))
  const request = sim.base.request

  sim.base.request = async (...args) => {
    const result = await request(...args)

    if (args[1]?.plug)
      sim.external((state) => {
        state.plugs[id][5] = 187655372
      })
    return result
  }

  const batch = await run(10, 1, () => {})

  assert.equal(batch.status, 'blocked', batch.reason)
  assert.deepEqual(
    sim.commits.map((c) => c.action),
    ['InsertSocketPlugFree'],
  )
})

test('restoring an aspect after slot 9 waits through stale duplicate eligibility and never repeats a write', async (t) => {
  const tick = fakeTime(t),
    data = account()

  data.build = (slot) => ({
    slot,
    overwrite: false,
    itemIds: [data.sub],
    sockets: [{ itemId: data.sub, socketIndex: 0, plugHash: slot === 9 ? 501 : 500 }],
  })
  const { sim, run } = scenario(tick, data, 42, { maxLag: 0 })
  const item = sim.base.item

  let once = false,
    failures = 0

  sim.base.item = async (...args) => {
    const row = await item(...args)

    if (data.state.slots['1'][8].items.length && !data.state.slots['1'][9].items.length) {
      if (!once) {
        once = true
        throw new DOMException('timeout', 'TimeoutError')
      }

      if (failures++ < 4) Object.assign(row.reusablePlugs.data.plugs[0][0], { canInsert: false, insertFailIndexes: [1] })
    }

    return row
  }

  const batch = await run(9, 2)

  assert.ok(failures >= 5)
  assert.equal(sim.commits.filter((c) => c.action === 'InsertSocketPlugFree').length, 2)
  assert.equal(batch.entries[1].timing.backoff.calls, 4)
})

test('300 second snapshot replication after lost acknowledgement still saves once', async (t) => {
  const tick = fakeTime(t),
    { run, sim } = scenario(tick, account(), 45, { maxLag: 0, faults: ['lost:SnapshotLoadout'] })

  for (const key of ['200,206', '200,206,205', '200,206,205,300', '200,206,205,305']) sim.replicas.set(`profile:${key}`, 300000)
  const batch = await run(1, 1)

  assert.ok(batch.entries[0].ended - batch.entries[0].started >= 300000)
})

test('slot 10 ignores a plug from two versions ago for 140s, but a new conflicting plug blocks', async (t) => {
  const tick = fakeTime(t)

  for (const older of [true, false]) {
    const data = account(),
      id = data.sub

    data.details[id].reusablePlugs.data.plugs[0].push(...[503, 504, 505].map((plugItemHash) => ({ plugItemHash, canInsert: true })))
    data.build = (slot) => ({
      slot,
      overwrite: false,
      itemIds: [id],
      sockets: [{ itemId: id, socketIndex: 0, plugHash: [501, 503, 504][slot - 8] }],
    })
    const { run, sim } = scenario(tick, data, 9, { maxLag: 0 })

    const get = sim.base.item,
      profile = sim.base.profile

    let until

    const conflict = () => {
      if (!data.state.slots['1'][8].items.length || data.state.slots['1'][9].items.length) return false
      until ??= Date.now() + 140000
      return Date.now() < until
    }

    sim.base.item = async (...args) => {
      const row = await get(...args)

      if (conflict()) row.sockets.data.sockets[0].plugHash = older ? 500 : 505
      return row
    }

    sim.base.profile = async (...args) => {
      const row = await profile(...args)

      if (conflict() && row.itemComponents) row.itemComponents.sockets.data[id].sockets[0].plugHash = older ? 500 : 505
      return row
    }

    const b = await run(8, 3, () => {})

    assert.equal(b.status, older ? 'completed' : 'blocked', b.reason)
    assert.equal(b.index, older ? 3 : 2)
    assert.equal(sim.commits.filter((c) => c.action === 'InsertSocketPlugFree').length, b.index)
    assert.equal(sim.commits.filter((c) => c.action === 'SnapshotLoadout').length, b.index)
  }
})

test('linked approvals reject duplicate destinations, unapproved overwrites and oversized groups before execution', async (t) => {
  const tick = fakeTime(t),
    data = gridAccount(),
    { sim, store } = scenario(tick, data, 11, {})

  const preview = (next) => previewBatch(sim.connect(), member, '1', [data.build(1)], 1, store, [], undefined, next)

  await assert.rejects(preview([data.build(1)]), /different slot/)
  await assert.rejects(preview([{ ...data.build(16), overwrite: false }]), /occupied/)
  await assert.rejects(preview(Array.from({ length: 11 }, (_, i) => data.build(i + 2))), /one to ten/)
  assert.equal(sim.commits.length, 0)
  assert.deepEqual(await store.recentPlans(), [])
})
