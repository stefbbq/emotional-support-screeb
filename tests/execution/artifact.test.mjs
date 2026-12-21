import test from 'node:test'
import assert from 'node:assert/strict'

import { account, member } from '../support/account.mjs'
import { simulator } from '../support/bungie.mjs'
import { artifactBucket } from '../../src/domain/inventory/inventory.ts'
import { setSockets } from '../../src/application/execution/direct.ts'
import { inventory } from '../../src/application/planning/search.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'

const setup = (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') })
  const accountData = account()
  const { state, definitions, details } = accountData

  const itemId = '9991',
    empty = 100,
    perk = 101,
    other = 102

  state.worn[1].push({ itemInstanceId: itemId, itemHash: 900, bucketHash: artifactBucket })
  state.plugs[itemId] = [empty, empty]
  const plug = (plugItemHash) => ({ plugItemHash, canInsert: true })

  const plugs = [
    [plug(empty), plug(perk), plug(other)],
    [plug(empty), plug(perk)],
  ]

  details[itemId] = { instance: { data: {} }, reusablePlugs: { data: { plugs } } }
  definitions.set(900, {
    displayProperties: { name: 'Synthetic Censer' },
    itemType: 0,
    inventory: { bucketTypeHash: artifactBucket },
    sockets: { socketEntries: plugs.map(() => ({ singleInitialItemHash: empty, reusablePlugSetHash: 90 })) },
  })
  for (const hash of [empty, perk, other]) definitions.set(hash, { plug: { plugCategoryIdentifier: 'artifact_perks' } })
  const sim = simulator(accountData, 42, (ms) => t.mock.timers.tick(ms), { maxLag: 0 })
  const db = new Map()
  const store = { getPlan: async (id) => structuredClone(db.get(id)), storePlan: async (id, v) => db.set(id, structuredClone(v)) }
  const change = { itemId, socketIndex: 0, plugHash: perk }
  const client = sim.connect()
  const run = (changes, preview = false) => setSockets(client, store, { characterId: '1', changes, preview })

  return { sim, state, client, store, change, run, plugs, definitions, empty, details }
}

test('artifact discovery, preview, free insert, readback and clear', async (t) => {
  const { sim, client, change, run, empty } = setup(t)
  const profile = await client.profile(member, [102, 200, 201, 205])
  const result = await inventory(client, profile, { characterId: '1', kind: 'artifact' })

  assert.equal(result.rows[0].slot, 'artifact')
  assert.equal((await run([change], true)).ready, true)
  assert.equal(sim.commits.length, 0)
  assert.equal((await run([change])).complete, true)
  assert.equal((await run([{ ...change, plugHash: empty }])).complete, true)
  assert.deepEqual(
    sim.commits.map((c) => c.action),
    ['InsertSocketPlugFree', 'InsertSocketPlugFree'],
  )
})

test('disabled, duplicate, wrong category and definition-only artifact choices never write', async (t) => {
  const { change, sim, plugs, run, definitions } = setup(t)
  const blocked = async (changes) => assert.equal((await run(changes)).ready, false)

  await blocked([change, { ...change, socketIndex: 1 }])
  plugs[0][1].canInsert = false
  await blocked([change])
  plugs[0][1].canInsert = true
  definitions.get(101).plug.plugCategoryIdentifier = 'unrelated'
  await blocked([change])
  definitions.get(101).plug.plugCategoryIdentifier = 'artifact_perks'
  plugs[0].splice(1, 1)
  definitions.get(900).sockets.socketEntries[0].reusablePlugItems = [{ plugItemHash: 101 }]
  await blocked([change])
  assert.equal(sim.commits.length, 0)
})

test('a ten-item queue verifies the artifact and restores the original perk for the following build', async (t) => {
  const { sim, client, change, store, state, empty } = setup(t)

  const builds = [
    { itemIds: [change.itemId], slot: 1, sockets: [change], overwrite: false },
    { itemIds: [state.worn[1][0].itemInstanceId], slot: 2, sockets: [], overwrite: false },
  ]

  const { batch } = await previewBatch(client, member, '1', builds, 1, store)

  batch.status = 'running'
  for (let i = 0; i < 6 && batch.status === 'running'; i++) await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed', batch.reason)

  for (const [i, hash] of [change.plugHash, empty].entries()) {
    const items = state.slots[1][i].items

    assert.equal(items.length, 10)
    assert.equal(items.find((row) => row.itemInstanceId === change.itemId).plugItemHashes[0], hash)
    assert.equal(batch.entries[i].verifiedPlugs, 1)
  }
})

test('comparison includes only available matching artifact choices and respects opt-out', async (t) => {
  const { compareBuilds } = await import('../../src/application/planning/compare.ts')
  const { client, definitions, change, sim, plugs } = setup(t)

  definitions.get(101).displayProperties = { name: 'Flint Striker', description: 'Solar abilities grant Radiant.' }
  definitions.get(102).displayProperties = { name: 'Reset', description: 'Solar bonus' }
  definitions.get(102).plug.plugCategoryIdentifier = 'artifact_reset'
  const args = { characterId: '1', goal: 'PvE', limit: 1, armorMods: false }
  const compare = async (options) => (await compareBuilds(client, member, { ...args, ...options })).options[0]
  const result = await compare({})

  assert.equal(result.artifactStatus, 'planned')
  assert.deepEqual(
    result.selection.sockets.filter((s) => s.itemId === change.itemId),
    [change],
  )
  assert.equal(result.artifactMods[0].name, 'Flint Striker')
  assert.equal(result.selection.itemIds.length, 10)
  assert.deepEqual((await compare({ artifactMods: false })).artifactMods, [])
  for (const socket of plugs) socket[1].canInsert = false
  assert.deepEqual((await compare({})).artifactMods, [])
  assert.equal(sim.commits.length, 0)
})

test('full Queensfoil Censer keeps useful perks and replaces launcher-only bonuses for Solar precision weapons', async () => {
  const { matchArtifact } = await import('../../src/application/planning/artifact.ts')
  const { catalogPlug } = await import('../../src/domain/inventory/catalog.ts')
  const perk = (h) => ({ ...catalogPlug(h), plugHash: h })
  const rays = { plugHash: 42, name: 'Rays of Precision', effect: 'While radiant, Solar precision final blows cause combatants to ignite.' }

  const sockets = [3153265450, 3547711349, 2903198437, 51032914, 51032915, 2317325398, 2317325399].map((h, socketIndex) => ({
    socketIndex,
    current: perk(h),
    choices: socketIndex === 6 ? [rays] : [],
  }))

  const artifact = { installed: sockets.map((s) => s.current.plugHash), sockets }

  const guns = [
    { type: 'Sniper Rifle', damage: 'Stasis' },
    { type: 'Scout Rifle', damage: 'Solar' },
    { type: 'Machine Gun', damage: 'Solar' },
  ]

  const changes = matchArtifact(artifact, 'Solar', guns, false)

  assert.deepEqual(
    changes.map((p) => [p.replaces, p.name]),
    [['Blast Radius', 'Rays of Precision']],
  )
  assert.deepEqual(matchArtifact(artifact, 'Solar', guns, true), [])
  guns[2].type = 'Rocket Launcher'
  assert.deepEqual(matchArtifact(artifact, 'Solar', guns, false), [])
})

test('seven local artifacts, automatic A to B to A, then no automatic changes for Trials or keep', async (t) => {
  const { client, sim, store, state, definitions, details, change } = setup(t)
  const { design } = await import('../../src/application/planning/design.ts')
  const a = change.itemId
  const b = '9992'

  definitions.get(101).displayProperties = { name: 'Flint Striker', description: 'Solar abilities grant Radiant.' }
  definitions.get(102).displayProperties = { name: 'Arc Surge', description: 'Arc abilities grant energy.' }

  for (let i = 2; i <= 7; i++) {
    const id = `999${i}`

    definitions.set(900 + i, { ...definitions.get(900), displayProperties: { name: `Artifact ${i}` } })
    state.carried[1].push({ itemInstanceId: id, bucketHash: artifactBucket, itemHash: 900 + i })
    state.plugs[id] = [100, 100]
    details[id] = { instance: { data: {} }, reusablePlugs: { data: { plugs: [[{ plugItemHash: 102, canInsert: i === 2 }]] } } }
  }

  details[a].reusablePlugs.data.plugs[0].pop()
  const solar = state.worn[1][8].itemInstanceId
  const arc = '7000'
  const subclass = state.worn[1][8]

  definitions.set(800, { ...definitions.get(subclass.itemHash), displayProperties: { name: 'Arcstrider' } })
  state.carried[1].push({ ...subclass, itemHash: 800, itemInstanceId: arc })
  state.plugs[arc] = [500]
  details[arc] = structuredClone(details[solar])
  sim.external(() => {})
  const reads = new Map()

  const counted = {
    ...client,
    item: async (m, id, c) => {
      reads.set(id, 1 + (reads.get(id) ?? 0))
      return client.item(m, id, c)
    },
  }

  const designed = await design(counted, member, '1', [{ subclass: 'Solar' }, { subclass: 'Arc', required: ['Arc Surge'] }], 'design', {})

  assert.equal(designed.artifacts.reported, 7)
  assert.equal(designed.artifacts.verified, 2)
  assert.ok(designed.builds[1].itemIds.includes(b))
  for (let i = 1; i <= 7; i++) assert.equal(reads.get(`999${i}`), 1)

  const builds = [solar, arc, solar, arc, arc].map((id, i) => ({
    slot: i + 1,
    itemIds: [id],
    sockets: [],
    overwrite: false,
    activity: i === 3 ? 'Trials of Osiris' : undefined,
    artifact: i === 4 ? 'keep' : undefined,
  }))

  const { batch } = await previewBatch(client, member, '1', builds, 1, store)

  batch.status = 'running'
  for (let i = 0; i < 35 && batch.status === 'running'; i++) await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed', batch.reason)
  const arts = state.slots[1].slice(0, 5).map((slot) => slot.items.find((r) => [a, b].includes(r.itemInstanceId)))

  assert.deepEqual(
    arts.map((r) => r?.itemInstanceId),
    [a, b, a, a, a],
  )
  assert.deepEqual(
    arts.map((r) => r?.plugItemHashes[0]),
    [101, 102, 101, 101, 101],
  )
  assert.equal(sim.commits.filter((c) => c.action === 'InsertSocketPlugFree').length, 2)
})
test('Creeping Chill needs both a Stasis gun and a way to slow or freeze', async () => {
  const { chooseArtifact } = await import('../../src/application/planning/artifact.ts')

  const pool = [
    {
      name: 'Frost',
      itemId: '1',
      installed: [],
      sockets: [
        {
          socketIndex: 0,
          choices: [{ name: 'Creeping Chill', plugHash: 1, effect: 'Stasis weapon final blows against slowed or frozen targets.' }],
        },
      ],
    },
  ]

  const score = (damage, effects) => chooseArtifact(pool, 'Stasis', [{ damage }], false, effects).score

  assert.equal(score('Stasis', ''), 0)
  assert.equal(score('Void', 'freeze'), 0)
  assert.ok(score('Stasis', 'freeze') > 0)
})
