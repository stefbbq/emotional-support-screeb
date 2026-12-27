import test from 'node:test'
import assert from 'node:assert/strict'

import { account, member } from '../support/account.mjs'
import { simulator } from '../support/bungie.mjs'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { catalogDefinition } from '../../src/domain/inventory/catalog.ts'
import { design } from '../../src/application/planning/design.ts'
import catalog from '../../src/domain/inventory/catalog.json' with { type: 'json' }
import library from '../../src/domain/builds/library.json' with { type: 'json' }
import { compile } from '../../scripts/strategies.mjs'
import curated from '../../strategies/curated.json' with { type: 'json' }

const hashOf = (name) => Number(Object.keys(catalog.gear).find((h) => catalog.gear[h][0] === name))
const plug = (name) => Number(Object.keys(catalog.plugs).find((h) => catalog.plugs[h][0] === name))
const request = { subclass: 'Solar', goal: 'support', required: ['Phoenix Cradle'], preferred: ['Sunshot'], slot: 1 }

const titan = (t, withGun = true, weapon = 'Sunshot') => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') })
  const a = account({ full: true })
  const { state, sub, definitions } = a

  state.characters[1].classType = 0
  for (const i of state.worn[1].slice(3)) definitions.get(i.itemHash).classType = 0
  definitions.get(state.worn[1][8].itemHash).displayProperties.name = 'Sunbreaker'
  state.plugs[sub] = [plug('Sol Invictus')]
  a.details[sub].reusablePlugs.data.plugs[0] = []

  const add = (slot, name) => {
    const h = hashOf(name),
      id = a.add(slot, state.vault, h)

    definitions.set(h, catalogDefinition(h))
    return id
  }

  const boots = add(6, 'Phoenix Cradle'),
    gun = withGun ? add(1, weapon) : undefined

  const sim = simulator(a, 53, (ms) => t.mock.timers.tick(ms), { maxLag: 0 })

  const client = sim.connect(),
    plans = new Map()

  const store = { getPlan: async (id) => structuredClone(plans.get(id)), storePlan: async (id, v) => plans.set(id, structuredClone(v)) }
  const run = (args, mode = 'design') => design(client, member, '1', [args], mode, {})

  return { state, sub, boots, gun, sim, client, store, plans, run }
}

test('Solar Titan designer and hand-built selections agree through full bags and verified save', async (t) => {
  const { sim, run, client, store, plans, boots, gun, sub } = titan(t)
  const auto = await run(request)
  const hand = await run({ ...request, itemIds: [boots, gun, sub] }, 'fill')

  assert.ok(auto.builds?.length, JSON.stringify(auto))
  assert.deepEqual(auto.builds, hand.builds)
  assert.equal(auto.options[0].strategy.exotic, 'Phoenix Cradle')
  assert.ok(auto.builds[0].itemIds.includes(gun))
  const exact = await run({ ...request, ...auto.builds[0] }, 'validate')

  assert.deepEqual(exact.builds, auto.builds)
  assert.equal(plans.size, 0)
  assert.equal(sim.commits.length, 0)
  const { batch } = await previewBatch(client, member, '1', auto.builds, 1, store)

  assert.ok(batch.entries[0].vaultMoves?.length)
  batch.vaultApproved = true
  batch.status = 'running'
  for (let i = 0; i < 15 && batch.status === 'running'; i++) await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed', batch.reason)
})
test('saved weapon exclusions apply before scoring, with exact pins and request overrides preserved', async (t) => {
  const { client, gun } = titan(t, true, 'Cloudstrike')

  const choose = (avoid, overrides = {}, mode = 'design') =>
    design(client, member, '1', [{ ...request, preferred: [], ...overrides }], mode, {
      avoid,
      exoticWeapons: true,
      prefer: ['Cloudstrike'],
    })

  const includesGun = (result) => result.builds[0].itemIds.includes(gun)

  assert.ok(includesGun(await choose([])))
  for (const term of ['Sniper Rifle', 'sniper rifles', 'Sniper', 'SNIPERS', 'Cloudstrike', gun])
    assert.equal(includesGun(await choose([term])), false, term)
  assert.ok(includesGun(await choose(['snipers'], { required: ['Cloudstrike'] })))
  assert.ok(includesGun(await choose(['snipers'], { itemIds: [gun] }, 'fill')))
  assert.ok(includesGun(await choose(['snipers'], { preferences: { avoid: [] } })))
})

test('preferences adapt but requirements block', async (t) => {
  const { run } = titan(t, false)
  const alt = await run(request)

  assert.equal(alt.options[0].strategy.exotic, 'Phoenix Cradle')
  assert.deepEqual(alt.options[0].unmet, ['Sunshot'])
  const missing = await run({ ...request, required: ['Sunshot'] })

  assert.match(missing.gaps[0].reason, /Sunshot/)
})
test('library deduplicates, checks every class and school, and quarantines changed mechanics', () => {
  const result = compile([curated, curated], library.rows)

  assert.equal(result.library.rows.length, 72)
  assert.equal(result.coverage.filter((g) => g.pass).length, 18)
  assert.deepEqual(result.review, [])
  const updated = compile([curated], library.rows, { ...catalog, version: 'next' })

  assert.equal(updated.library.version, 'next')
  assert.equal(updated.library.rows.length, library.rows.length)
  assert.throws(() => compile([], library.rows), /Incomplete feed/)
  assert.equal(compile([[...curated, { ...curated[0], trigger: 'conflicting' }]], library.rows).review[0].reason, 'Conflicting variant')

  const broken = compile([curated], library.rows, {
    ...catalog,
    plugs: { ...catalog.plugs, [library.rows[0].intrinsic]: ['', '', 'Changed Sunspot condition'] },
  })

  assert.equal(broken.review[0].key, library.rows[0].key)
  assert.equal(broken.library.rows.length, 71)
})

test('full grid shares one snapshot, preserves both halves of Void and uses fewer upstream reads', async (t) => {
  const a = account()
  const { state } = a

  for (const [i, name] of ['Arcstrider', 'Nightstalker', 'Revenant', 'Threadrunner'].entries()) {
    a.add(8, state.carried[1], 8000 + i, 1)
    a.definitions.get(8000 + i).displayProperties.name = name
  }

  const sim = simulator(a, 42, () => {}, { maxLag: 0 })
  const base = sim.connect()

  let total = 0,
    profiles = 0

  const counted = { ...base }

  for (const method of ['profile', 'item', 'definition', 'catalogVersion']) {
    counted[method] = (...args) => {
      total++
      if (method === 'profile') profiles++
      return base[method](...args)
    }
  }

  const requests = Array.from({ length: 20 }, (_, i) => ({
    slot: i + 1,
    subclass: ['Solar', 'Arc', 'Void', 'Stasis', 'Strand'][Math.floor(i / 4)],
    role: i % 4 === 3 ? 'pvp' : 'clear',
  }))

  const prefs = { variety: true }

  const measure = async () => {
    total = profiles = 0
    const start = performance.now()
    const result = await design(counted, member, '1', requests, 'design', prefs)

    return { result, reads: total, profiles, ms: Math.round(performance.now() - start), bytes: JSON.stringify(result).length }
  }

  const { result, ...cold } = await measure()
  const { result: again, ...warm } = await measure()

  assert.deepEqual(result, again)
  assert.equal(cold.profiles, 1)
  assert.deepEqual(result.gaps, [])
  assert.deepEqual(
    result.options.map((r) => r.school),
    requests.map((r) => r.subclass),
  )
  assert.equal(result.builds[9].slot, 10)
  assert.equal(result.nextBuilds[0].slot, 11)
  total = 0
  for (const b of requests) await design(counted, member, '1', [b], 'design', prefs)
  assert.ok(total > cold.reads)
  const db = new Map()
  const before = performance.now()

  const { batch } = await previewBatch(
    base,
    member,
    '1',
    result.builds,
    1,
    {
      getPlan: async (id) => db.get(id),
      storePlan: async (id, v) => db.set(id, v),
    },
    [],
    undefined,
    result.nextBuilds,
  )

  assert.equal(batch.entries.length, 20)
  t.diagnostic(JSON.stringify({ cold, warm, individualReads: total, previewMs: Math.round(performance.now() - before) }))
  assert.equal(sim.commits.length, 0)
})

test('role changes select different loops and a hard ability failure cannot become a fallback', async (t) => {
  const { state, run, sim } = titan(t)
  const worn = state.worn[1][8].itemInstanceId

  sim.external((s) => {
    s.plugs[worn] = [500]
  })
  const broken = await run(request)

  assert.equal(broken.builds.length, 0)
  assert.match(broken.gaps[0].reason, /Sol Invictus/)
  const { roleFit, coordinate } = await import('../../src/domain/builds/ranking.ts')
  const group = library.rows.slice(0, 4)
  const best = (aim) => group.toSorted((a, b) => roleFit(b, aim, false) - roleFit(a, aim, false))[0].role

  assert.equal(best('support'), 'support')
  assert.equal(best('boss damage'), 'boss')
  const mk = (id, score) => ({ models: [id], score, changes: 0, transfers: 0 })

  assert.equal(coordinate([[mk(1, 50), mk(2, 49)], [mk(1, 50)]], true)[0].models[0], 2)
  assert.equal(coordinate([[mk(1, 50), mk(2, 10)], [mk(1, 50)]], true)[0].models[0], 1)
})

test('the assistant controls exact validation, filling and replacement independently', async (t) => {
  const { run, sub, boots, gun, state, sim, client } = titan(t)
  const energy = state.worn[1][1].itemInstanceId
  const hand = { ...request, itemIds: [sub, boots, energy], artifact: 'keep' }
  const exact = await run(hand, 'validate')

  assert.deepEqual(exact.builds[0].itemIds, hand.itemIds)
  assert.deepEqual(exact.builds[0].sockets, [])
  const pinned = await run({ ...hand, required: ['Phoenix Cradle', 'Sol Invictus'] }, 'validate')

  assert.deepEqual(pinned.builds[0].sockets, [{ itemId: sub, socketIndex: 0, plugHash: plug('Sol Invictus') }])
  const filled = await run(hand, 'fill')

  assert.ok(filled.builds[0].itemIds.includes(energy))
  assert.ok(!filled.builds[0].itemIds.includes(gun))
  const improved = await run({ ...hand, preferences: { exoticWeapons: true } }, 'optimize')

  assert.ok(improved.builds[0].itemIds.includes(gun))
  assert.ok(improved.builds[0].itemIds.includes(boots))
  const conflict = await run({ ...hand, required: [gun] }, 'fill')

  assert.match(conflict.gaps[0].reason, /Conflicting/)
  const bad = await run({ ...hand, sockets: [{ itemId: sub, socketIndex: 0, plugHash: 502 }] }, 'validate')

  assert.equal(bad.builds.length, 0)
  const prefs = { prefer: ['Sunshot'], variety: true }
  const temp = await design(client, member, '1', [{ ...request, preferred: [energy] }], 'design', prefs)

  assert.ok(temp.builds[0].itemIds.includes(energy))
  assert.deepEqual(prefs, { prefer: ['Sunshot'], variety: true })
  assert.equal(sim.commits.length, 0)
})
