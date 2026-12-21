import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BungieClient } from '../../src/infrastructure/bungie/bungie.ts'
import { PreviewBlocked, stopBatch } from '../../src/application/queue/batch.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { receipt, summary } from '../../src/application/queue/receipt.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { assessPiece } from '../../src/application/planning/armorAdvice.ts'
import { energyReport } from '../../src/application/planning/energy.ts'

const member = { membershipId: '88', membershipType: 3 }

const helmet = 3448274439,
  arms = 3551918588,
  heavy = 953998645,
  subclass = 3284755031

const fixture = () => {
  const db = new Map()

  const store = {
    storePlan: async (id, op) => db.set(id, structuredClone(op)),
    getPlan: async (id) => structuredClone(db.get(id)),
    recentPlans: async () => [...db.values()],
  }

  const defs = {
    1: ['Renewal Grasps', arms, true],
    2: ['Old helmet', helmet],
    3: ['Celestial Nighthawk', helmet, true],
    4: ['Replacement gloves', arms],
    5: ['Caliban’s Hand', arms, true],
    6: ['Aurora Dawn', heavy],
    7: ['Gunslinger', subclass],
    8: ['New heavy', heavy],
    9: ['Other helmet', helmet],
  }

  const item = (id) => ({ itemInstanceId: id, itemHash: +id, bucketHash: defs[id][1] })
  const slots = Array.from({ length: 20 }, () => ({ items: [], nameHash: 0, colorHash: 0, iconHash: 0 }))

  const state = {
    characters: { data: { 1: { characterId: '1', classType: 1 } } },
    characterEquipment: { data: { 1: { items: ['1', '2', '6', '7'].map(item) } } },
    characterInventories: { data: { 1: { items: ['3', '4', '5', '8', '9'].map(item) } } },
    profileInventory: { data: { items: [] } },
    characterLoadouts: { data: { 1: { loadouts: slots } } },
  }

  const start = structuredClone(state)
  const calls = []
  let stamp = Date.now() + 10000

  const client = new (class extends BungieClient {
    async loadoutPresets() {
      return {
        loadoutNameHashes: [2738852079, 2755629636, 752612103],
        loadoutColorHashes: [1693821591, 1693821585],
        loadoutIconHashes: [814121290, 1143786719],
      }
    }
    async definition(type, hash) {
      if (this.failOnce === hash) {
        delete this.failOnce
        return
      }

      const [name, bucket, exotic] = defs[hash]

      return {
        itemType: bucket === heavy ? 3 : bucket === subclass ? 16 : 2,
        displayProperties: { name },
        inventory: { bucketTypeHash: bucket },
        equippingBlock: { uniqueLabelHash: exotic ? 761097285 : 0 },
      }
    }
    equip(id) {
      const carried = state.characterInventories.data[1].items
      const equipped = state.characterEquipment.data[1].items
      const a = carried.findIndex((i) => i.itemInstanceId === id)

      assert.ok(a >= 0)

      const b = equipped.findIndex((i) => i.bucketHash === carried[a].bucketHash)

      ;[carried[a], equipped[b]] = [equipped[b], carried[a]]
    }
    async request(path, body) {
      if (!body) {
        stamp = Math.max(stamp, Date.now())
        const stale = this.lag && path.includes('components=200,205,206') && ++this.guards % 2 === 0

        return {
          ...structuredClone(stale ? start : state),
          responseMintedTimestamp: new Date(stale ? stamp - 5000 : ++stamp).toISOString(),
        }
      }

      if (path.endsWith('EquipItems/')) {
        calls.push(body.itemIds)
        if (this.disconnect) throw Error('lost response')

        const equipResults = body.itemIds.flatMap((id) => {
          if (this.omit === id) return []
          const code = this.refuse?.[id]?.shift() ?? 1

          if (code === 1) this.equip(id)
          return [{ itemInstanceId: id, equipStatus: code }]
        })

        return { equipResults }
      }

      assert.ok(path.endsWith('SnapshotLoadout/'))
      calls.push(`save ${body.loadoutIndex + 1}`)
      slots[body.loadoutIndex] = { ...body, items: structuredClone(state.characterEquipment.data[1].items) }
    }
  })()

  const build = (itemIds, slot = 1) => ({ itemIds, slot, sockets: [], overwrite: false })
  const preview = (builds = [build(['3', '4'])]) => previewBatch(client, member, '1', builds, 123, store)

  const step = async (b) => {
    b.status = 'running'
    await stepBatch(b, client, store)
  }

  return { client, calls, build, preview, slots, step, state, db }
}

test('Hunter releases each Exotic first, restyles an overwrite and confirms once per slot', async () => {
  const { calls, slots, build, preview, step } = fixture()

  slots[0] = { items: [{ itemInstanceId: '1' }], nameHash: 2738852079, colorHash: 1693821591, iconHash: 814121290 }
  const { batch, previews } = await preview([{ ...build(['3', '4']), overwrite: true }, build(['2', '5'], 2)])

  assert.deepEqual(
    previews.map((p) => p.releaseFirst),
    [['4'], ['2']],
  )
  assert.equal(previews[0].before.name, 'Prismatic')
  assert.deepEqual(previews[0].appearance, { name: 'Solar', color: 'Orange', icon: 'Solar' })
  assert.equal(previews[0].gear.find((g) => g.itemId === '6').origin, 'retained')
  assert.deepEqual(calls, [])
  await step(batch)
  await step(batch)
  assert.deepEqual(calls, [['4'], ['3'], 'save 1', ['2'], ['5'], 'save 2'])
  assert.deepEqual(receipt(batch).confirmedSlots, [1, 2])
  assert.equal(batch.entries[0].timing.backoff, undefined)
})

test('an earlier inventory after readback waits for a newer mint before the next slot', async () => {
  const { client, calls, build, preview, step } = fixture()
  const read = client.profile.bind(client)
  const now = Date.now()
  let caughtUp = false

  client.profile = async (member, c) => {
    const data = await read(member, c)

    const delta = caughtUp
      ? c.join(',') === '200,206'
        ? 30000
        : 21000
      : c.join(',') === '200,206'
        ? 18000
        : c.join(',') === '200,205,206'
          ? 3000
          : 9000

    return { ...data, responseMintedTimestamp: new Date(now + delta).toISOString() }
  }

  const { batch } = await preview([build(['1', '2'], 3), build(['1', '2'], 4)])

  await step(batch)
  await step(batch)
  assert.deepEqual(calls, ['save 3'])
  assert.equal(batch.entries[1].freshness.latest, new Date(now + 18000).toISOString())
  caughtUp = true
  await step(batch)
  assert.deepEqual(receipt(batch).confirmedSlots, [3, 4])
  assert.deepEqual(calls, ['save 3', 'save 4'])
  assert.equal(batch.entries[0].check.observed.mintedAt, new Date(now + 9000).toISOString())
})

test('restart after partial refusal retries only the refused item once', async () => {
  const { client, calls, build, preview, step } = fixture()

  client.refuse = { 3: [1641] }
  const { batch } = await preview([build(['3', '4', '8'])])

  await step(batch)
  assert.match(receipt(batch).message, /Nighthawk refused.*1641/)
  const resumed = structuredClone(batch)

  await step(resumed)
  assert.deepEqual(calls, [['4'], ['3', '8'], ['3'], 'save 1'])
  assert.equal(resumed.status, 'completed')
})

test('permanent refusal, exhausted retry and manual completion', async () => {
  for (const codes of [[1640], [1641, 1641]]) {
    const { client, calls, preview, step } = fixture()
    const count = codes.length

    client.refuse = { 3: codes }
    const { batch } = await preview()

    for (let n = 0; n < count + 1; n++) await step(batch)
    assert.equal(batch.status, 'blocked')
    assert.equal(calls.length, 1 + count)
    client.equip('3')
    await step(batch)
    assert.equal(batch.status, 'completed')
    assert.equal(calls.at(-1), 'save 1')
  }
})

test('lost and missing item results pause after 90s without repeating or guessing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  for (const opt of [{ disconnect: true }, { omit: '4' }]) {
    const { client, calls, preview, step } = fixture()

    Object.assign(client, opt)
    const { batch } = await preview()

    await step(batch)
    t.mock.timers.tick(91000)
    await step(batch)
    assert.equal(batch.status, 'paused')
    await step(batch)
    assert.equal(batch.status, 'paused')
    assert.deepEqual(calls, [['4']])
    assert.deepEqual(receipt(batch).pendingSlots, [1])
  }
})

test('20 seconds of stale final guards never snapshot old gear or replay equips', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { client, calls, preview, step } = fixture()

  client.guards = 0
  client.lag = true
  const { batch } = await preview()

  for (let n = 0; n < 10; n++) {
    await step(batch)
    assert.equal(batch.status, 'running')
    t.mock.timers.tick(2000)
  }

  assert.deepEqual(calls, [['4'], ['3']])
  client.lag = false
  await step(batch)
  assert.equal(batch.status, 'completed')
  assert.deepEqual(calls, [['4'], ['3'], 'save 1'])
})

test('independent previews resolve a transient definition and distinguish retained and restored gear', async () => {
  const { client, preview, build, state } = fixture()

  client.failOnce = 8
  const before = structuredClone(state)
  const [a, b] = await Promise.all([preview([build(['8']), build(['7'], 2)]), preview()])

  assert.ok(!a.previews[0].gear.some((g) => g.itemId === '6'))
  assert.equal(a.previews[1].gear.find((g) => g.itemId === '6').origin, 'restored')
  assert.equal(b.previews[0].gear.find((g) => g.itemId === '6').origin, 'retained')
  assert.deepEqual(state, before)
})

test('two ten-slot collections preserve a stopped grid and require overwrite for 16', async () => {
  const { build, preview, step, slots, calls } = fixture()
  const prior = { items: [{ itemInstanceId: '1' }], nameHash: 2755629639, colorHash: 3871954961, iconHash: 1143786713 }

  slots[15] = prior
  const grid = Array.from({ length: 20 }, (_, i) => build(['7'], i + 1))
  const { batch } = await preview(grid.slice(0, 10))

  await step(batch)
  await step(batch)
  stopBatch(batch, 'paused')
  assert.equal(calls.length, 2)
  assert.deepEqual(receipt(batch).untouchedSlots, [3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(slots[15], prior)
  for (let i = 2; i < 10; i++) await step(batch)
  assert.equal(batch.status, 'completed')
  assert.equal(summary(batch).durationMs.samples, 10)
  await assert.rejects(preview(grid.slice(10)), /occupied/)
  grid[15].overwrite = true
  const next = await preview(grid.slice(10))

  for (let i = 0; i < 10; i++) await step(next.batch)
  assert.deepEqual(
    calls,
    grid.map((b) => `save ${b.slot}`),
  )
})

test('legacy upgrade quotes need a verified path, with a free alternative and no paid calls', async () => {
  const { client, state } = fixture()
  const energy = { energyUsed: 6, energyCapacity: 7 }

  const item = {
    instance: { data: { energy } },
    sockets: { data: { sockets: [{ plugHash: 1980618587 }, { plugHash: 3482456151 }] } },
    reusablePlugs: { data: { plugs: { 0: [1180408010, 2113881316].map((plugItemHash) => ({ plugItemHash, canInsert: true })) } } },
  }

  const def = {
    sockets: { socketEntries: [{}, { reusablePlugItems: [3482456152, 3482456153].map((plugItemHash) => ({ plugItemHash })) }] },
  }

  client.definition = async () => undefined

  const check = () =>
    assessPiece(client, member, '1', state, '1', item, def, [{ itemId: '1', socketIndex: 0, plugHash: 1180408010 }], ['1'], true)

  const first = await check()

  assert.equal(first.generation, 'Armor 2.0')
  assert.equal(first.shortBy, 2)
  assert.equal(first.alternatives[0].frees, 2)
  assert.deepEqual(first.upgrade.steps, [8, 9])
  assert.equal(first.upgrade.cost, 'unknown')
  client.definition = async () => ({ materials: [{ itemHash: 100, count: 2, deleteOnAction: true, countIsConstant: true }] })
  state.profileCurrencies = { data: { items: [{ itemHash: 100, quantity: 3 }] } }
  assert.equal((await check()).upgrade.cost[0].shortBy, 1)
  item.reusablePlugs.data.plugs[0][0].canInsert = false
  assert.equal((await check()).upgrade, undefined)
  const full = energyReport({ energyCapacity: 10, energyUsed: 9 }, [{ plugHash: 2024015889 }], [{ cost: 3, delta: 3 }])

  assert.equal(full.generation, 'Armor 3.0')
  assert.match(full.guidance, /Masterworking will not/)
  assert.equal(energyReport(energy, [], []).generation, 'unknown')
})

test('a shared piece produces one actionable issue with both destinations and no writes', async () => {
  const { client, build, preview, calls } = fixture()
  const base = client.request.bind(client)

  client.request = async (path, body) =>
    path.includes('/Item/')
      ? {
          item: { data: { itemHash: 1 } },
          instance: { data: { energy: { energyCapacity: 7, energyUsed: 6 } } },
          sockets: { data: { sockets: [{ plugHash: 1980618587 }, { plugHash: 3482456151 }] } },
          reusablePlugs: { data: { plugs: { 0: [1180408010, 2113881316].map((plugItemHash) => ({ plugItemHash, canInsert: true })) } } },
        }
      : base(path, body)
  const builds = [4, 6].map((slot) => ({ ...build(['1'], slot), sockets: [{ itemId: '1', socketIndex: 0, plugHash: 1180408010 }] }))

  await assert.rejects(preview(builds), (error) => {
    assert.ok(error instanceof PreviewBlocked)
    const [piece] = error.details.armor

    assert.equal(piece.shortBy, 2)
    assert.deepEqual(piece.affectedSlots, [4, 6])
    assert.equal(piece.alternatives[0].type, 'cheaper_mod')
    return true
  })
  assert.deepEqual(calls, [])
})

test('legacy journals and malformed multi-item replies never authorize replay', async () => {
  for (const legacy of [true, false]) {
    const { client, preview, step, db, calls } = fixture()
    const { batch } = await preview()

    if (legacy) db.get(batch.entries[0].id).writes['equip:1'] = 'accepted'
    else {
      const request = client.request.bind(client)

      client.request = async (path, body) => {
        if (!body) return request(path)
        calls.push(body.itemIds)
        return {
          equipResults: [
            { itemInstanceId: '4', equipStatus: 1641 },
            { itemInstanceId: '4', equipStatus: 1 },
          ],
        }
      }
    }

    await step(batch)
    await step(batch)
    assert.equal(batch.entries[0].status, 'waiting')
    assert.equal(calls.length, legacy ? 0 : 1)
  }
})

test('a new third item during verification stops the snapshot', async () => {
  const { client, calls, step, preview } = fixture()

  client.lag = true
  client.guards = 0
  const { batch } = await preview()

  await step(batch)
  client.lag = false
  client.equip('9')
  await step(batch)
  assert.equal(batch.status, 'blocked')
  assert.match(batch.reason, /Unexpected gear/)
  assert.deepEqual(calls, [['4'], ['3']])
})

test('same-slot Exotic swaps stay single-phase and overwrites replace all three legacy presets', async () => {
  const { calls, preview, step, build, slots } = fixture()

  slots[0] = { items: [{ itemInstanceId: '1' }], nameHash: 2738852079, colorHash: 1693821591, iconHash: 814121290 }
  const { batch, previews } = await preview([{ ...build(['5']), overwrite: true, appearance: { preserve: true } }])

  assert.deepEqual(previews[0].appearance, { name: 'Solar', color: 'Orange', icon: 'Solar' })
  assert.deepEqual(previews[0].releaseFirst, [])
  await step(batch)
  assert.deepEqual(calls, [['5'], 'save 1'])
})

test('measure ten gear-only, shared armor and full-mod slots under identical simulated latency', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const buckets = [helmet, arms, 14239492, 20886954, 1585787867]
  const empty = [787139317, 1285086138, 1659393211, 79843948, 1137289077]
  const mods = [644105, 95934356, 293178904, 56663992, 84503918]

  for (const count of [0, 1, 5]) {
    const { client, preview, step, build, state, calls } = fixture()
    const gear = buckets.map((bucketHash, i) => ({ itemHash: 100 + i, itemInstanceId: String(100 + i), bucketHash }))

    state.characterEquipment.data[1].items = gear
    const live = gear.map((_, i) => [1980618587, empty[i], empty[i]])
    const desired = gear.map((_, i) => [2113881316, mods[i], mods[i]])
    const baseline = structuredClone(live)
    const request = client.request.bind(client)
    let inserts = 0

    client.definition = async (_, hash) => ({ itemType: 2, inventory: { bucketTypeHash: buckets[hash - 100] } })

    client.request = async (path, body) => {
      if (body?.plug) {
        t.mock.timers.tick(550)
        live[Number(body.itemId) - 100][body.plug.socketIndex] = body.plug.plugItemHash
        inserts++
        return
      }

      t.mock.timers.tick(50)
      if (!path.includes('/Item/')) return request(path, body)
      const i = Number(path.split('/Item/')[1].split('/')[0]) - 100

      return {
        item: { data: gear[i] },
        instance: { data: { energy: { energyCapacity: 10, energyUsed: live[i].filter((v, j) => v !== baseline[i][j]).length } } },
        sockets: { data: { sockets: live[i].map((plugHash) => ({ plugHash })) } },
        reusablePlugs: {
          data: {
            plugs: live[i].map((_, j) => [baseline[i][j], desired[i][j]].map((plugItemHash) => ({ plugItemHash, canInsert: true }))),
          },
        },
      }
    }

    const builds = Array.from({ length: 10 }, (_, n) => ({
      ...build(
        gear.map((i) => i.itemInstanceId),
        n + 1,
      ),
      sockets: gear
        .slice(0, count)
        .flatMap(({ itemInstanceId }, i) =>
          (n % 2 ? baseline : desired)[i].map((plugHash, socketIndex) => ({ itemId: itemInstanceId, socketIndex, plugHash })),
        ),
    }))

    const { batch } = await preview(builds)

    for (let n = 0; n < 10; n++) await step(batch)
    assert.equal(batch.status, 'completed', batch.reason)
    assert.equal(calls.length, 10)
    assert.equal(inserts, 30 * count)
    const timing = summary(batch).durationMs

    assert.equal(timing.samples, 10)
    assert.ok(batch.entries.every((e) => !e.timing.backoff))
    t.diagnostic(`${count * 3} mods per slot, simulated milliseconds ${JSON.stringify(timing)}`)
  }
})

test('a save guard with identical gear but a regressing mint cannot authorize a snapshot', async () => {
  const { client, calls, preview, step } = fixture()
  const { batch } = await preview()
  const fetch = client.profile.bind(client)
  let stale = true

  client.profile = async (m, c) => {
    const v = await fetch(m, c)

    if (stale && c.join(',') === '200,205,206')
      v.responseMintedTimestamp = new Date(Date.parse(v.responseMintedTimestamp) - 75000).toISOString()
    return v
  }

  await step(batch)
  assert.deepEqual(calls, [['4'], ['3']])
  const entry = batch.entries[0]

  assert.ok(Date.parse(entry.lastProfile.mintedAt) > Date.parse(entry.freshness.observed))
  assert.equal(entry.check.snapshotSent, false)
  stale = false
  await step(structuredClone(batch))
  assert.deepEqual(calls, [['4'], ['3'], 'save 1'])
})

test('the pause prompt names the completed range, the issue and one simple decision', async () => {
  const { build, preview } = fixture()
  const { batch } = await preview([4, 5, 6, 7].map((slot) => build(['7'], slot)))

  batch.index = 3
  for (const entry of batch.entries.slice(0, 3)) entry.status = 'confirmed'
  stopBatch(batch, 'paused', 'Ignoring a stale or conflicting equipment read. No further progress.')
  const out = receipt(batch)

  assert.match(out.message, /Saved slots 4 through 6. Paused at slot 7.*older gear.*No save sent/)
  assert.equal(out.decision.question, 'Should I try again or leave it paused for now?')
  assert.doesNotMatch(out.decision.question, /cancel|revision|skip/i)
  assert.deepEqual(out.decision.choices, ['resume', 'skip', 'revise', 'cancel'])
})

test('Hunter preview restores the original aspect after Gyrfalcon without unlocking other plugs', async () => {
  const { client, preview, build, calls, state } = fixture()

  const original = 187655372,
    stylish = 187655374,
    locked = 187655375

  const source = {
    item: { data: { itemHash: 7 } },
    sockets: { data: { sockets: [{ plugHash: original, isEnabled: true }] } },
    reusablePlugs: {
      data: {
        plugs: {
          0: [
            { plugItemHash: original, canInsert: false, insertFailIndexes: [1] },
            { plugItemHash: stylish, canInsert: true },
            { plugItemHash: locked, canInsert: false, insertFailIndexes: [1] },
          ],
        },
      },
    },
  }

  client.item = async () => source
  const aspect = (plugHash, slot) => ({ ...build(['7'], slot), sockets: [{ itemId: '7', socketIndex: 0, plugHash }] })
  const { previews } = await preview([aspect(stylish, 9), build(['7'], 10), aspect(stylish, 11)])

  assert.deepEqual(
    previews.map((p) => p.changes[0].plugHash),
    [stylish, original, stylish],
  )
  assert.equal(previews[1].changes[0].origin, 'restored')
  assert.equal(source.reusablePlugs.data.plugs[0][0].canInsert, false)
  assert.equal(source.sockets.data.sockets[0].plugHash, original)
  await assert.rejects(preview([aspect(stylish, 9), aspect(locked, 10)]), PreviewBlocked)
  const shared = source.reusablePlugs.data.plugs[0]

  delete source.reusablePlugs
  const definition = client.definition.bind(client)

  client.definition = async (type, hash) => ({
    ...(await definition(type, hash)),
    sockets: { socketEntries: [{ reusablePlugSetHash: 44 }] },
  })
  state.characterPlugSets = { data: { 1: { plugs: { 44: shared } } } }
  const again = await preview([aspect(stylish, 9), build(['7'], 10)])

  assert.equal(again.previews[1].changes[0].plugHash, original)
  assert.equal(shared[0].canInsert, false)
  shared[0].insertFailIndexes = [0, 1]
  await assert.rejects(preview([aspect(stylish, 9), build(['7'], 10)]), PreviewBlocked)
  assert.deepEqual(calls, [])
})

test('per-item release acknowledgement skips stale intermediate inventory and verifies before saving', async () => {
  const { client, calls, preview, step } = fixture()
  const { batch } = await preview()
  const profile = client.profile.bind(client)
  const seen = []

  client.profile = async (m, c) => {
    const v = await profile(m, c)

    if (c.includes(201) && calls.length === 1) {
      seen.push(c.join(','))
      if (!c.includes(304)) v.responseMintedTimestamp = new Date(Date.now() - 120000).toISOString()
    }

    return v
  }

  await step(batch)
  assert.equal(batch.status, 'completed')
  assert.deepEqual(seen, [])
  assert.ok(batch.entries[0].timing.profile.calls >= 2)
  assert.deepEqual(calls, [['4'], ['3'], 'save 1'])
})

test('a stale loadout readback switches to a newer profile without submitting another save', async () => {
  const { client, calls, preview, step } = fixture()
  const { batch } = await preview()
  const profile = client.profile.bind(client)

  client.profile = async (m, c) => {
    const v = await profile(m, c)

    if (c.join(',') === '200,206') v.responseMintedTimestamp = new Date(Date.now() - 120000).toISOString()
    return v
  }

  await step(batch)
  assert.equal(batch.entries[0].check.snapshotSent, true)
  assert.equal(batch.index, 0)
  await step(batch)
  assert.equal(batch.status, 'completed')
  assert.deepEqual(calls, [['4'], ['3'], 'save 1'])
})

test('queue keeps character plug sets after equip and on restart, including a real locked socket', async () => {
  for (const locked of [false, true]) {
    const { client, calls, preview, build, step } = fixture()
    const mod = 644105
    let current = 787139317

    const original = client.definition.bind(client),
      request = client.request.bind(client)

    client.definition = async (t, h) =>
      h === 71 ? undefined : { ...(await original(t, h)), sockets: { socketEntries: [{ reusablePlugSetHash: 71 }] } }
    client.item = async () => ({
      item: { data: { itemHash: 2, itemInstanceId: '2' } },
      instance: { data: { energy: { energyCapacity: 10, energyUsed: 0 } } },
      sockets: { data: { sockets: [{ plugHash: current }] } },
    })

    client.request = async (path, body) => {
      if (body?.plug) {
        current = body.plug.plugItemHash
        calls.push('mod')
        return
      }

      const v = await request(path, body)

      if (!body && path.split('components=')[1]?.split(',').includes('305'))
        v.characterPlugSets = { data: { 1: { plugs: { 71: [{ plugItemHash: mod, canInsert: !locked || !calls.length }] } } } }
      return v
    }

    const { batch } = await preview([{ ...build(['2', '8'], 7), sockets: [{ itemId: '2', socketIndex: 0, plugHash: mod }] }])

    await step(batch)

    if (locked) {
      assert.equal(batch.status, 'blocked')
      assert.match(batch.reason, /Old helmet.*socket 0/i)
      assert.deepEqual(calls, [['8']])
    } else {
      assert.equal(batch.status, 'completed', batch.reason)
      assert.deepEqual(calls, [['8'], 'mod', 'save 7'])
    }
  }
})

test('a matching socket response confirms freed energy, unrelated or incomplete responses require a read', async (t) => {
  const { writeBuildSockets } = await import('../../src/application/execution/changeSockets.ts')

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  for (const mode of ['match', 'wrong', 'incomplete', 'missing']) {
    let reads = 0,
      writes = 0

    const details = {
      item: { data: { itemInstanceId: '77' } },
      sockets: { data: { sockets: [{ plugHash: 31 }, { plugHash: 22 }] } },
      reusablePlugs: { data: { plugs: { 1: [{ plugItemHash: 32, canInsert: true }] } } },
    }

    const client = {
      request: async () => {
        writes++
        t.mock.timers.tick(550)
        const item = structuredClone(details)

        if (mode === 'wrong') item.item.data.itemInstanceId = '78'
        if (mode === 'incomplete') delete item.reusablePlugs
        if (mode === 'missing') return
        return { item }
      },
      item: async () => {
        reads++
        return details
      },
    }

    const plan = [
      { itemId: '77', socketIndex: 0, plugHash: 31, previousPlug: 21, mod: { delta: -1 } },
      { itemId: '77', socketIndex: 1, plugHash: 32, previousPlug: 22, mod: { delta: 1 } },
    ]

    const v = await writeBuildSockets(client, member, '1', plan)

    assert.equal(v.complete, true)
    assert.equal(writes, 2)
    assert.equal(reads, mode === 'match' ? 0 : 1)
  }
})

test('restart after all socket writes verifies one fresh equipment view without replaying mods', async () => {
  const { client, build, preview, calls, step, db } = fixture()

  const itemId = '2',
    plugHash = 644105

  client.item = async () => ({
    item: { data: { itemHash: 2 } },
    instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
    sockets: { data: { sockets: [{ plugHash: 787139317 }] } },
    reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: plugHash, canInsert: true }] } } },
  })
  const { batch } = await preview([{ ...build(['2'], 7), sockets: [{ itemId, socketIndex: 0, plugHash }] }])
  const op = db.get(batch.entries[0].id)

  op.writes['socket:2:0'] = 'accepted'
  op.lastWriteAt = Date.now()
  const read = client.profile.bind(client)

  let individual = 0,
    active = false

  client.item = async () => {
    individual++
    return { sockets: { data: { sockets: [{ plugHash: 787139317 }] } } }
  }

  client.profile = async (m, c) => {
    const p = await read(m, c)

    if (c.includes(305)) p.itemComponents = { sockets: { data: { 2: { sockets: [{ plugHash, isEnabled: active }] } } } }
    return p
  }

  await step(batch)
  assert.deepEqual(calls, [])
  assert.equal(batch.entries[0].status, 'waiting')
  assert.equal(individual, 1)
  active = true
  await step(batch)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(individual, 1)
  assert.deepEqual(calls, ['save 7'])
})

test('an item read timeout after equip retries only the read and preserves the approved build', async () => {
  const { client, build, preview, calls, step } = fixture()

  const itemId = '2',
    plugHash = 644105

  let current = 787139317,
    failures = 0

  const request = client.request.bind(client)

  client.request = async (path, body) => {
    if (body?.plug) {
      current = body.plug.plugItemHash
      calls.push('mod')
      return
    }

    return request(path, body)
  }

  client.item = async () => {
    if (calls.length === 1 && failures++ === 0) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    return {
      item: { data: { itemHash: 2 } },
      instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
      sockets: { data: { sockets: [{ plugHash: current }] } },
      reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: plugHash, canInsert: true }] } } },
    }
  }

  const { batch } = await preview([{ ...build(['2', '8'], 8), sockets: [{ itemId, socketIndex: 0, plugHash }] }])

  await step(batch)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(batch.entries[0].timing.item.errors, 1)
  assert.deepEqual(calls, [['8'], 'mod', 'save 8'])
})

test('slot 9 waits for conflicting socket reads but blocks a real change and identifies it', async () => {
  const { client, preview, step, calls, build, state } = fixture()

  const itemId = '2',
    plugHash = 644105

  let current = 787139317
  const live = { plugHash: current, isEnabled: true }

  state.itemComponents = { sockets: { data: { 2: { sockets: [live] } } } }
  client.item = async () => ({
    item: { data: { itemHash: 2 } },
    instance: { data: { energy: { energyUsed: 3, energyCapacity: 10 } } },
    sockets: { data: { sockets: [{ plugHash: current }] } },
    reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: plugHash, canInsert: true }] } } },
  })
  const { batch } = await preview([{ ...build(['2'], 9), sockets: [{ itemId, socketIndex: 0, plugHash }] }])

  current = 1388734897
  await step(batch)
  assert.equal(batch.entries[0].status, 'waiting', batch.reason)
  assert.match(batch.entries[0].reason, /Old helmet.*socket 0/i)
  live.plugHash = current
  await step(batch)
  assert.equal(batch.status, 'blocked')
  assert.match(batch.reason, /Old helmet.*socket 0.*Kinetic Siphon/)
  assert.deepEqual(calls, [])
})

test('accepted mod count survives a stale first save readback', async () => {
  const { client, preview, step, calls, build } = fixture()

  const itemId = '2',
    plugHash = 644105

  let current = 787139317
  const request = client.request.bind(client)

  client.request = async (path, body) => {
    if (body?.plug) {
      current = body.plug.plugItemHash
      calls.push('mod')
      return
    }

    const response = await request(path, body)

    if (!body && path.endsWith('components=200,206')) response.responseMintedTimestamp = new Date(1000).toISOString()
    return response
  }

  client.item = async () => ({
    item: { data: { itemHash: 2 } },
    instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
    sockets: { data: { sockets: [{ plugHash: current }] } },
    reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: plugHash, canInsert: true }] } } },
  })
  const { batch } = await preview([{ ...build(['2'], 8), sockets: [{ itemId, socketIndex: 0, plugHash }] }])

  await step(batch)
  assert.equal(receipt(batch).current.acceptedSockets, 1)
  assert.equal(receipt(batch).current.check.snapshotSent, true)
  assert.deepEqual(calls, ['mod', 'save 8'])
})

test('a restarted queue reads unfinished pieces only and verifies every socket before saving', async () => {
  const { client, build, preview, step, calls, db } = fixture()

  const changes = [
    { itemId: '2', socketIndex: 0, plugHash: 644105 },
    { itemId: '1', socketIndex: 0, plugHash: 95934356 },
  ]

  const current = { 2: 787139317, 1: 1285086138 }
  const reads = []
  const request = client.request.bind(client)

  client.request = async (path, body) => {
    if (body?.plug) {
      current[body.itemId] = body.plug.plugItemHash
      calls.push(`mod ${body.itemId}`)
      return
    }

    return request(path, body)
  }

  client.item = async (_, id, components) => {
    reads.push([id, components.join(',')])
    return {
      item: { data: { itemHash: +id } },
      instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
      sockets: { data: { sockets: [{ plugHash: current[id] }] } },
      reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: changes.find((c) => c.itemId === id).plugHash, canInsert: true }] } } },
    }
  }

  const { batch } = await preview([{ ...build(['1', '2'], 9), sockets: changes }])
  const op = db.get(batch.entries[0].id)

  op.writes['socket:2:0'] = 'accepted'
  op.lastWriteAt = Date.now()
  current['2'] = 644105
  reads.length = 0
  await step(batch)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.deepEqual(calls, ['mod 1', 'save 9'])
  assert.deepEqual(
    reads.filter(([, k]) => k !== '305').map(([id]) => id),
    ['1'],
  )
  assert.deepEqual(
    reads
      .filter(([, k]) => k === '305')
      .map(([id]) => id)
      .sort(),
    ['1', '2'],
  )
})

test('a fresh complete equipped piece avoids another lookup, but a stale, partial or conflicting one does not', async () => {
  const { planBuildSockets } = await import('../../src/application/execution/planSockets.ts')
  const { client, state } = fixture()
  const change = { itemId: '2', socketIndex: 0, plugHash: 644105 }
  const before = 787139317

  const details = {
    item: { data: { itemHash: 2, itemInstanceId: '2' } },
    instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
    sockets: { data: { sockets: [{ plugHash: before, isEnabled: true }] } },
    reusablePlugs: { data: { plugs: { 0: [{ plugItemHash: change.plugHash, canInsert: true }] } } },
  }

  const journal = {
    data: { batchId: 'queue', lastWriteAt: 1000, selection: { slot: 9 }, writes: {}, previousPlugs: { 'socket:2:0': before } },
  }

  let gets = 0

  client.item = async () => {
    gets++
    return details
  }

  for (const variant of ['full', 'old', 'missing', 'changed', 'disabled', 'wrong copy']) {
    const p = structuredClone(state)

    p.responseMintedTimestamp = new Date(variant === 'old' ? 999 : 1010).toISOString()
    p.itemComponents = structuredClone({
      instances: { data: { 2: details.instance.data } },
      sockets: { data: { 2: details.sockets.data } },
      reusablePlugs: { data: { 2: details.reusablePlugs.data } },
    })
    if (variant === 'missing') delete p.itemComponents.instances
    if (variant === 'changed') p.itemComponents.sockets.data[2].sockets[0].plugHash = 1388734897
    if (variant === 'disabled') p.itemComponents.reusablePlugs.data[2].plugs[0][0].canInsert = false
    if (variant === 'wrong copy') p.characterEquipment.data[1].items[1].itemInstanceId = '22'
    gets = 0
    const r = await planBuildSockets(client, member, '1', [change], p, ['2'], journal)

    assert.equal(r.ready, true, variant)
    assert.equal(gets, variant === 'full' ? 0 : 1, variant)
  }
})
