import assert from 'node:assert/strict'
import { test } from 'node:test'

import { compareBuilds } from '../../src/application/planning/compare.ts'
import { searchInventory } from '../../src/application/planning/search.ts'
import { saveBuild } from '../../src/application/execution/save.ts'
import { applyBuild } from '../../src/application/execution/crafting.ts'
import { operation, persist } from '../../src/application/execution/operations.ts'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import catalog from '../../src/domain/inventory/catalog.json' with { type: 'json' }

const member = { membershipId: '1', membershipType: 3 }

const storage = () => {
  const map = new Map()

  return { getPlan: async (id) => structuredClone(map.get(id)), storePlan: async (id, v) => map.set(id, structuredClone(v)) }
}

const account = () => {
  const vault = [],
    equipped = [],
    carried = [],
    instances = {},
    sockets = {}

  const loadouts = Array.from({ length: 20 }, () => ({ nameHash: 2166136261, colorHash: 2166136261, iconHash: 0, items: [] }))

  const profile = {
    characters: { data: { 100: { characterId: '100', classType: 2 }, 200: { characterId: '200', classType: 1 } } },
    profileInventory: { data: { items: vault } },
    characterInventories: { data: { 100: { items: carried }, 200: { items: [] } } },
    characterEquipment: { data: { 100: { items: equipped }, 200: { items: [] } } },
    characterLoadouts: { data: { 100: { loadouts } } },
    itemComponents: { instances: { data: instances }, sockets: { data: sockets } },
  }

  let id = 1000

  const add = (hash, dest = vault, power = 475, active = []) => {
    const itemInstanceId = String(++id)
    const bucketHash = dest === vault ? 138197802 : catalog.gear[hash]?.[3]

    dest.push({ itemInstanceId, itemHash: hash, bucketHash })
    instances[itemInstanceId] = { primaryStat: { value: power } }
    sockets[itemInstanceId] = { sockets: active.map((plugHash) => ({ plugHash, isEnabled: true })) }
    return itemInstanceId
  }

  const client = {
    profile: async () => structuredClone(profile),
    catalogVersion: async () => catalog.version,
    definition: async (_, hash) => {
      const g = catalog.gear[hash]

      return g && { itemType: g[1], displayProperties: { name: g[0] }, inventory: { bucketTypeHash: g[3] }, classType: g[5] }
    },
    item: async (_, id) => ({
      item: { data: equipped.find((i) => i.itemInstanceId === id) },
      sockets: { data: structuredClone(sockets[id]) },
    }),
    loadoutPresets: async () => ({ loadoutNameHashes: [12], loadoutColorHashes: [13], loadoutIconHashes: [14] }),
  }

  return { add, profile, client, vault, equipped, carried, loadouts, sockets }
}

test('whole vault search counts distinct items and copies before pagination, including low Power', async (t) => {
  const { add, profile, client, vault } = account()

  for (const hash of [1363886209, 2376481550, 3325463374]) add(hash)
  for (const [hash] of Object.entries(catalog.gear)
    .filter(([, row]) => row[1] === 2)
    .slice(0, 750))
    add(+hash)
  for (const hash of [2399110176, 1891561814, 3118061004]) add(hash)
  add(3766045777, vault, 10)
  add(1363886209)
  const query = { slot: 'power', rarity: 'Exotic', limit: 3 }
  const search = (extra = {}) => searchInventory(client, profile, { ...query, ...extra }, '1')
  const start = performance.now()
  const first = await search()

  assert.ok(first.complete && first.moreMatches)
  assert.equal(first.definitions, 7)
  assert.equal(first.copies, 8)
  const result = await search({ element: 'Void' })

  assert.equal(result.items[0].name, 'Black Talon')
  assert.equal(result.items[0].power, 10)
  assert.equal(result.copies, 1)
  t.diagnostic(`Two local filtered queries across 758 copies in ${Math.round(performance.now() - start)}ms`)
  vault.reverse()
  assert.equal((await search({ cursor: first.nextCursor })).items.length, 3)
  await assert.rejects(search({ cursor: first.nextCursor, element: 'Solar' }), /Restart/)
  add(123456789)
  await assert.rejects(search({ cursor: first.nextCursor }), /Restart/)
  assert.equal((await search()).countMeaning, 'at_least')
  vault.pop()
  delete profile.characterInventories.data[200]
  assert.equal((await search()).complete, false)
})

test('Void comparison checks actual rolls, exotic requirements, linked effects and source equipment', async () => {
  const { add, client, profile, equipped } = account()

  add(2849050827, equipped, 0, [1656118681, 2321824284, 2321824287, 3232422679, 2272984666])

  for (const bucket of [3448274439, 3551918588, 14239492, 20886954, 1585787867]) {
    add(
      +Object.keys(catalog.gear).find((h) => {
        const g = catalog.gear[h]

        return g[3] === bucket && g[4] === 'Legendary' && g[5] === 2
      }),
      equipped,
    )
  }

  add(2533990645, equipped)
  add(1851777734, equipped)
  add(1832481283, equipped, 481)
  const betterRoll = add(1832481283, undefined, 465, [3523296417])

  add(3098328572, profile.characterEquipment.data[200].items, 484)
  add(3488362707)
  add(925466716)
  const result = await compareBuilds(client, member, { characterId: '100', subclass: 'Void', goal: 'fun grenades', limit: 3 })
  const best = result.options[0]

  assert.equal(best.anchor, "Nezarec's Sin")
  assert.equal(best.selection.itemIds.length, 9)
  assert.ok(best.selection.itemIds.includes(betterRoll))
  assert.equal(result.comparison[1].candidates.length, 3)
  assert.ok(result.rejected.some((i) => i.name === 'Phoenix Protocol'))
  assert.ok(
    result.comparison[1].candidates.some(
      (i) => i.name === 'The Recluse' && i.action === 'replace_on_source' && i.automaticReplacement === 'vault',
    ),
  )
  const effects = Object.fromEntries(best.effects.map((e) => [e.name, e.effect]))

  assert.match(effects['Abyssal Extractors'], /Void final blows/)
  assert.match(effects['Child of the Old Gods'], /weakening/)
  assert.doesNotMatch(effects['Child of the Old Gods'], /overshield/i)
  assert.match(effects['Feed the Void'], /Devour/)
})

for (const slot of [5, 11])
  for (const direct of [true, false]) {
    test(`placeholder presets and delayed readback, slot ${slot}${direct ? ' direct' : ' via build'}`, async () => {
      const { add, client, equipped, loadouts } = account()
      const itemIds = [add(2849050827, equipped)]
      const args = { characterId: '100', itemIds, sockets: [], slot, overwrite: false }
      const state = storage()
      let posts = 0

      client.request = async (path, body) => {
        assert.match(path, /SnapshotLoadout/)
        assert.deepEqual([body.nameHash, body.colorHash, body.iconHash, body.loadoutIndex], [12, 13, 14, slot - 1])
        posts++

        const update = () => {
          loadouts[slot - 1] = {
            nameHash: body.nameHash,
            colorHash: body.colorHash,
            iconHash: body.iconHash,
            items: [{ itemInstanceId: itemIds[0] }],
          }
        }

        if (slot === 5) update()
        else {
          setTimeout(update, 150)
          throw new Error('Response timed out')
        }
      }

      const run = async () => {
        const journal = await operation(state, member, args)

        return direct
          ? saveBuild(client, member, '100', slot, false, args, journal)
          : applyBuild(client, member, { ...args, preview: false }, journal, true)
      }

      assert.equal((await run()).savedSlot, slot)
      assert.equal((await run()).savedSlot, slot)
      assert.equal(posts, 1)
    })
  }

test('stale sockets do not replay after resuming. Expired plans and other memberships cannot resume', async () => {
  const { add, client, equipped, sockets } = account()
  const id = add(2849050827, equipped, 0, [11, 12, 13, 14])
  const changes = [0, 1, 2, 3].map((socketIndex) => ({ itemId: id, socketIndex, plugHash: 901 + socketIndex }))
  const args = { characterId: '100', itemIds: [id], sockets: changes, overwrite: false, preview: false }
  const read = client.item

  client.item = async (...a) => ({
    ...(await read(...a)),
    reusablePlugs: {
      data: {
        plugs: changes.map((c) => [{ plugItemHash: c.plugHash, canInsert: true }]),
      },
    },
  })
  const sent = []

  client.request = async (_, body) => {
    sent.push(body.plug.socketIndex)
    if (sent.length === 4) sockets[id].sockets[3].plugHash = 904
  }

  const state = storage()
  const j = await operation(state, member, args)

  assert.equal((await applyBuild(client, member, args, j, false)).status, 'continue')
  const resume = async () => applyBuild(client, member, args, await operation(state, member, undefined, j.id), true)
  const waiting = await resume()

  assert.equal(waiting.status, 'continue')
  assert.equal(waiting.retryAfterMs, 2000)
  assert.equal(waiting.pendingSockets, 3)
  assert.equal(waiting.remainingSockets, 1)
  assert.deepEqual(sent, [0, 1, 2])
  for (let i = 0; i < 3; i++) sockets[id].sockets[i].plugHash = changes[i].plugHash
  assert.equal((await resume()).status, 'applied')
  assert.deepEqual(sent, [0, 1, 2, 3])
  await assert.rejects(operation(state, { ...member, membershipId: '2' }, undefined, j.id), /expired/)
  await state.storePlan(j.id, { ...j.data, expiresAt: 0 })
  await assert.rejects(resume(), /expired/)
})

test('slot 16 progresses on another piece while accepted mods lag, then saves exactly once', async () => {
  const { add, client, equipped, sockets, loadouts, profile } = account()

  profile.characters.data[100].classType = 1
  const helmet = add(30472172, equipped, 475, [1980618587, 11, 12])
  const arms = add(12440395, equipped, 475, [1980618587])

  const changes = [1180408010, 901, 902, 1435557120].map((plugHash, i) => ({
    itemId: i < 3 ? helmet : arms,
    socketIndex: i % 3,
    plugHash,
  }))

  const args = { characterId: '100', itemIds: [helmet, arms], sockets: changes, overwrite: false, preview: false, slot: 16 }
  const read = client.item
  const sent = []
  let saves = 0

  client.item = async (m, id) => ({
    ...(await read(m, id)),
    instance: { data: { energy: { energyUsed: 0, energyCapacity: 10 } } },
    reusablePlugs: { data: { plugs: changes.filter((c) => c.itemId === id).map((c) => [{ plugItemHash: c.plugHash, canInsert: true }]) } },
  })

  client.request = async (path, body) => {
    if (body?.plug) {
      sent.push(body.plug.plugItemHash)
      if (body.itemId === arms) sockets[arms].sockets[0].plugHash = body.plug.plugItemHash
    } else if (body) {
      assert.equal(body.loadoutIndex, 15)
      saves++
      loadouts[15] = { ...body, items: args.itemIds.map((itemInstanceId) => ({ itemInstanceId })) }
    } else if (path.includes('/Item/')) return client.item(member, path.split('/Item/')[1].split('/')[0])
    else return client.profile()
  }

  const store = storage()
  const j = await operation(store, member, args)
  const first = await applyBuild(client, member, args, j, false)

  assert.equal(first.remainingSockets, 1)
  const resume = async () => applyBuild(client, member, args, await operation(store, member, undefined, j.id), true)
  const second = await resume()

  assert.equal(second.pendingSockets, 3)
  assert.equal(second.changedSockets, 1)
  assert.equal(second.remainingSockets, 0)
  assert.equal(saves, 0)
  assert.equal(new Set(sent).size, 4)
  sockets[helmet].sockets[0].plugHash = 777
  assert.equal((await resume()).status, 'blocked')
  sockets[helmet].sockets[0].plugHash = 1980618587
  // Simulate a queued job resuming the same persisted write journal.
  const op = await store.getPlan(j.id)

  op.batchId = 'batch'
  await store.storePlan(j.id, op)
  const entry = { id: j.id, slot: 16, changed: 4, attempts: 0, waits: 0, timing: {} }
  const batch = { id: 'batch', member, characterId: '100', entries: [entry], index: 0, status: 'running', expires: op.expiresAt }
  const start = Date.now()

  await stepBatch(batch, client, store)
  assert.equal(entry.status, 'waiting')
  assert.equal(entry.pendingSockets, 3)
  assert.ok(batch.next >= start + 2000)
  assert.equal(saves, 0)
  for (const { socketIndex, plugHash } of changes.slice(0, 3)) sockets[helmet].sockets[socketIndex].plugHash = plugHash
  await stepBatch(batch, client, store)
  assert.equal(batch.status, 'completed')
  assert.equal(sent.length, 4)
  assert.equal(saves, 1)
})

test('an unacknowledged insert waits without repeating the write or advancing other items', async () => {
  const { add, client, equipped, sockets } = account()
  const ids = [2849050827, 925466716].map((hash) => add(hash, equipped, 475, [11]))

  const args = {
    characterId: '100',
    itemIds: ids,
    overwrite: false,
    preview: false,
    sockets: ids.map((itemId) => ({ itemId, socketIndex: 0, plugHash: 901 })),
  }

  const read = client.item

  client.item = async (...a) => ({ ...(await read(...a)), reusablePlugs: { data: { plugs: [[{ plugItemHash: 901, canInsert: true }]] } } })
  const sent = []

  client.request = async (_, body) => {
    sent.push(body.itemId)
    if (body.itemId === ids[0]) throw Error('Timed out')
    sockets[body.itemId].sockets[0].plugHash = 901
  }

  const j = await operation(storage(), member, args)
  const run = () => applyBuild(client, member, args, j, true)

  assert.equal((await run()).waitingForReadback, true)
  assert.equal((await run()).waitingForReadback, true)
  assert.deepEqual(sent, [ids[0]])
  sockets[ids[0]].sockets[0].plugHash = 901
  assert.equal((await run()).status, 'applied')
  assert.deepEqual(sent, ids)
})

test('a moved source item or newly occupied destination invalidates the preview before writes', async () => {
  const { add, client, profile, loadouts } = account()
  const item = add(1832481283, profile.characterEquipment.data[200].items)
  const replacementId = add(3098328572, profile.characterInventories.data[200].items)

  const args = {
    characterId: '100',
    itemIds: [item],
    replacements: [{ equippedId: item, replacementId }],
    sockets: [],
    slot: 5,
    overwrite: false,
  }

  const j = await operation(storage(), member, args)
  const plan = await applyBuild(client, member, { ...args, preview: true }, j, false)

  assert.equal(plan.sourceChanges[0].replacementId, replacementId)
  loadouts[4].items = [{ itemInstanceId: '99' }]
  const execute = () => applyBuild(client, member, { ...args, preview: false }, j, true)

  assert.equal((await execute()).stage, 'save')
  loadouts[4].items = []
  profile.characterInventories.data[200].items.length = 0
  assert.equal((await execute()).stage, 'source')
  assert.deepEqual(j.data.writes, {})
})

test('accepted snapshots survive a stale read and are verified later without any extra write', async () => {
  const { verifyLoadout } = await import('../../src/application/execution/loadouts.ts')
  const { client, add, equipped, loadouts, profile } = account()
  const itemIds = [add(2849050827, equipped)]
  const args = { characterId: '100', slot: 5, itemIds, sockets: [], overwrite: false }

  profile.responseMintedTimestamp = new Date(Date.now() - 60000).toISOString()
  const state = storage()
  let posted
  let requests = 0

  client.request = async (path, body) => {
    posted = body
    requests++
  }

  const j = await operation(state, member, args)
  const result = await applyBuild(client, member, { ...args, preview: false }, j, true)

  assert.equal(result.status, 'accepted')
  assert.equal(result.outcome, 'accepted')
  assert.equal(result.freshness, 'stale')
  assert.ok(!('saved' in result))
  assert.equal(result.operationId, j.id)
  const resume = await operation(state, member, undefined, result.operationId)

  resume.data.writes.save = 'sent'
  assert.equal((await verifyLoadout(client, member, resume)).outcome, 'pending')
  resume.data.writes.save = 'accepted'
  const competing = await operation({ ...state, recentPlans: async () => [resume.data] }, member, args, undefined, false, true)

  await assert.rejects(applyBuild(client, member, { ...args, preview: true }, competing, false), /reserves/)
  loadouts[4] = { ...posted, items: [{ itemInstanceId: itemIds[0] }] }
  assert.equal((await verifyLoadout(client, member, resume)).outcome, 'accepted')
  profile.responseMintedTimestamp = new Date().toISOString()
  assert.equal((await verifyLoadout(client, member, resume)).outcome, 'confirmed')
  assert.equal(requests, 1)
})

test('Prismatic Hunter replaces Alpha on overwrite even if another slot is Prismatic', async () => {
  const { describeStyle, saveStyle } = await import('../../src/application/execution/loadouts.ts')
  const { client, profile, equipped, add, loadouts } = account()

  profile.characters.data[100].classType = 1
  client.loadoutPresets = async () => ({
    loadoutNameHashes: [752612103, 2738852079],
    loadoutIconHashes: [814121290],
    loadoutColorHashes: [1677044031],
  })
  add(4282591831, equipped)
  loadouts[0] = { nameHash: 2738852079, items: [{ itemInstanceId: '77' }] }
  loadouts[2] = { nameHash: 752612103, iconHash: 814121290, colorHash: 1677044031, items: [{ itemInstanceId: '88' }] }
  assert.deepEqual(describeStyle(await saveStyle(client, profile, '100', 3)), { name: 'Prismatic', color: 'Pink', icon: 'Prismatic' })
})

test('automatic Void styling allows duplicate names and manual changes preserve other fields', async () => {
  const { chooseStyle, describeStyle, saveStyle } = await import('../../src/application/execution/loadouts.ts')
  const { client, profile, equipped, add, loadouts } = account()

  const p = {
    loadoutNameHashes: [752612103, 752612102, 2755629642],
    loadoutColorHashes: [3871954967, 1693821588],
    loadoutIconHashes: [1143786716, 1143786712],
  }

  client.loadoutPresets = async () => p
  add(2849050827, equipped)
  const ids = await saveStyle(client, profile, '100', 5)

  assert.deepEqual(describeStyle(ids), { name: 'Void', color: 'Purple', icon: 'Void' })
  loadouts[4] = { ...ids, items: [{ itemInstanceId: '77' }] }
  loadouts[2] = { ...ids, nameHash: 752612103, items: [{ itemInstanceId: '88' }] }
  assert.equal(describeStyle(await saveStyle(client, profile, '100', 6)).name, 'Void')
  const manual = chooseStyle(p, loadouts[4], [], undefined, { name: 'beta' })

  assert.deepEqual(manual, { ...ids, nameHash: 752612102 })
  assert.throws(() => chooseStyle(p, loadouts[4], [], undefined, { name: 'Unsupported' }), /Unknown preset/)
})

test('armor planner budgets all sockets, honors blocked options and frees energy before spending', async () => {
  const { armorPlanner, preferences } = await import('../../src/application/planning/armor.ts')
  const { client, add, equipped, profile, sockets } = account()
  const id = add(925466716, equipped, 475, [787139317, 2595839237])
  const energy = { energyCapacity: 10, energyUsed: 9, energyUnused: 1 }

  profile.itemComponents.instances.data[id].energy = energy

  const options = [[2773358872, 1210012576], [644105]].map((row) =>
    row.map((plugItemHash) => ({ plugItemHash, canInsert: plugItemHash !== 1210012576 })),
  )

  const read = client.item

  client.item = async (...a) => ({ ...(await read(...a)), instance: { data: { energy } }, reusablePlugs: { data: { plugs: options } } })
  const choose = armorPlanner(client, member, profile, '100')
  const piece = { itemId: id, itemHash: 925466716, slot: 'helmet', energy }
  const plan = await choose(piece, preferences('grenade', 'Void'))

  assert.equal(plan.after, 10)
  assert.deepEqual(
    plan.changes.map((c) => c.delta),
    [-2, 3],
  )
  assert.deepEqual(
    plan.changes.map((c) => c.plugHash),
    [644105, 2773358872],
  )

  const args = {
    characterId: '100',
    itemIds: [id],
    overwrite: false,
    preview: false,
    sockets: plan.changes.map(({ socketIndex, plugHash }) => ({ itemId: id, socketIndex, plugHash })).reverse(),
  }

  const bad = { ...args, sockets: args.sockets.slice(0, 1) }
  const rejected = await applyBuild(client, member, bad, await operation(storage(), member, bad), true)

  assert.equal(rejected.status, 'blocked')
  assert.match(rejected.problems[0].reason, /energy budget/)
  const writes = []

  client.request = async (_, { plug }) => {
    writes.push(plug.socketIndex)
    sockets[id].sockets[plug.socketIndex].plugHash = plug.plugItemHash
  }

  const applied = await applyBuild(client, member, args, await operation(storage(), member, args), true)

  assert.equal(applied.status, 'applied')
  assert.deepEqual(writes, [1, 0])
  assert.ok(applied.verification.matches)
})

test('Hunter planning pairs Lucky Raspberry with Arcbolt, rejects an unavailable Specter and selects only owned explosive perks', async () => {
  const { add, client, profile, equipped, carried } = account()

  profile.characters.data[100].classType = 1
  const arc = add(2328211300, equipped, 0, [1323461861])

  add(3785442599, carried, 0, [4249729126])

  for (const bucket of [3448274439, 3551918588, 14239492, 20886954, 1585787867]) {
    add(
      +Object.keys(catalog.gear).find((h) => {
        const g = catalog.gear[h]

        return g[3] === bucket && g[4] === 'Legendary' && g[5] === 1
      }),
      equipped,
    )
  }

  add(2533990645, equipped)
  add(1851777734, equipped)
  const energy = add(1832481283, equipped, 475, [3523296417])
  const raspberry = add(419976111)
  const balance = add(2340803152)
  const old = client.item

  client.item = async (...args) => ({
    ...(await old(...args)),
    reusablePlugs: {
      data: {
        plugs: {
          0: [
            {
              plugItemHash: args[1] === arc ? 1582574009 : 2835214897,
              canInsert: args[1] === arc,
            },
          ],
        },
      },
    },
  })
  profile.itemComponents.reusablePlugs = { data: { [energy]: { plugs: { 0: [{ plugItemHash: 2675184851, canInsert: true }] } } } }

  const build = (subclass, id) =>
    compareBuilds(client, member, {
      characterId: '100',
      goal: 'PvE explosive perks',
      retain: [id, energy],
      subclass,
      limit: 1,
      armorMods: false,
    })

  const first = await build('Arc', raspberry)

  assert.equal(first.options[0].anchor, 'Lucky Raspberry')
  assert.deepEqual(first.options[0].abilities, ['Arcbolt Grenade'])
  assert.deepEqual(first.options[0].selection.sockets.map((x) => x.plugHash).sort(), [1582574009, 2675184851])
  profile.itemComponents.reusablePlugs.data[energy].plugs[0][0].canInsert = false
  assert.equal((await build('Arc', raspberry)).options[0].selection.sockets.length, 1)
  const locked = await build('Strand', balance)

  assert.equal(locked.options.length, 0)
  assert.match(locked.rejected[0].reason, /Threaded Specter/)
})

test('a foreground build runs only from its own approved preview and resolves the first empty slot in it', async () => {
  const { runBuild, verifyOperation } = await import('../../src/application/execution/builds.ts')
  const { add, client, equipped, loadouts } = account()

  client.membership = async () => member
  const itemIds = [add(2849050827, equipped)]

  loadouts[0].items = [{ itemInstanceId: '99' }]
  const checked = []

  const state = {
    ...storage(),
    previews: storage(),
    batch: {
      checkIdle: async (target) => {
        checked.push(target)
      },
    },
  }

  let posts = 0

  client.request = async (path, body) => {
    assert.match(path, /SnapshotLoadout/)
    posts++
    loadouts[body.loadoutIndex] = {
      nameHash: body.nameHash,
      colorHash: body.colorHash,
      iconHash: body.iconHash,
      items: [{ itemInstanceId: itemIds[0] }],
    }
  }

  const build = { characterId: '100', itemIds, sockets: [], firstEmpty: true }

  await assert.rejects(runBuild(client, state, { ...build, preview: false }), /first empty slot in preview/)
  const preview = await runBuild(client, state, { ...build, preview: true })

  assert.equal(preview.status, 'preview')
  assert.equal(preview.slot, 2)
  const run = { characterId: '100', planId: preview.planId, preview: false }

  await assert.rejects(runBuild(client, state, { ...run, slot: 2 }), /just the plan ID/)
  await assert.rejects(runBuild(client, state, { ...run, characterId: '200' }), /different character/)
  const unapproved = await operation(state, member, { characterId: '100', itemIds, sockets: [], slot: 3, overwrite: false })

  await persist(unapproved)
  await assert.rejects(runBuild(client, state, { ...run, planId: unapproved.id }), /preview is required/)
  assert.equal(posts, 0)
  const saved = await runBuild(client, state, run)

  assert.equal(saved.status, 'saved')
  assert.equal(saved.savedSlot, 2)
  assert.deepEqual(checked.at(-1), { membershipId: '1', characterId: '100', slot: 2 })
  assert.equal((await runBuild(client, state, run)).status, 'saved')
  assert.equal(posts, 1)
  assert.equal((await verifyOperation(client, state, { operationId: preview.planId })).outcome, 'confirmed')
  for (const row of loadouts) row.items = [{ itemInstanceId: '99' }]
  assert.deepEqual(await runBuild(client, state, { ...build, preview: true }), { status: 'blocked', reason: 'No available empty slot.' })
})

test('a refusal carries its code. Wording alone never selects one', async () => {
  const { toolResult } = await import('../../src/interfaces/mcp/result.ts')
  const { Refusal } = await import('../../src/shared/refusal.ts')
  const { BungieRejection, BungieThrottle } = await import('../../src/domain/game.ts')

  const fail = (error) =>
    toolResult(async () => {
      throw error
    })

  assert.deepEqual(await fail(new Refusal('STALE_REVISION', 'Preview again.')), { error: 'Preview again.', code: 'STALE_REVISION' })
  assert.equal((await fail(new Error('The Expired Reserved Permission hand cannon is occupied.'))).code, 'ACTION_FAILED')
  assert.equal((await fail(new BungieRejection('No room', 1642))).code, 'BUNGIE_1642')
  assert.equal((await fail(new BungieThrottle('Slow down', 3000))).value.retryAfterMs, 3000)
  const state = storage()

  await assert.rejects(operation(state, member, undefined, 'missing-plan-id'), (e) => e instanceof Refusal && e.code === 'STALE_REVISION')
  const { client, add, equipped, loadouts } = account()
  const itemIds = [add(2849050827, equipped)]

  loadouts[4].items = [{ itemInstanceId: '99' }]
  const journal = await operation(state, member, { characterId: '100', slot: 5, itemIds, sockets: [], overwrite: false })

  await assert.rejects(
    saveBuild(client, member, '100', 5, false, { itemIds }, journal),
    (e) => e instanceof Refusal && e.code === 'SLOT_UNAVAILABLE',
  )
})
