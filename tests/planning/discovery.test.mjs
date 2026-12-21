import assert from 'node:assert/strict'
import test from 'node:test'

import { solveArmor } from '../../src/application/planning/optimizer.ts'
import { journal } from '../../src/application/progression/journey.ts'
import { questPath } from '../../src/application/progression/questPath.ts'
import { ownedPlugs, wishlistMatch } from '../../src/domain/loot/rolls.ts'
import { searchInventory } from '../../src/application/planning/search.ts'
import { auditLoadouts, evaluateLoot } from '../../src/application/planning/assessment.ts'
import data from '../../src/domain/progression/indexes.json' with { type: 'json' }
import { elementPosition } from '../../src/application/execution/loadouts.ts'
import { compareBuilds } from '../../src/application/planning/compare.ts'
import { preferences } from '../../src/application/planning/armor.ts'
import catalog from '../../src/domain/inventory/catalog.json' with { type: 'json' }

const character = { characterId: '1', classType: 2, dateLastPlayed: '2026-01-01' }

test('the index includes all requirements of every supported title, including medals', () => {
  const titles = Object.values(data.titles)

  assert.ok(titles.length)
  for (const [name, , children] of titles) for (const hash of children) assert.ok(data.records[hash], `${name} missing requirement ${hash}`)
})

const demo = () => {
  const profile = {
    characters: { data: { 1: character } },
    characterEquipment: { data: { 1: { items: [] } } },
    characterInventories: { data: { 1: { items: [] } } },
    profileInventory: { data: { items: [] } },
    characterLoadouts: { data: { 1: { loadouts: [] } } },
    itemComponents: { stats: { data: {} }, sockets: { data: {} }, reusablePlugs: { data: {} }, instances: { data: {} } },
  }

  const client = { profile: async () => profile, catalogVersion: async () => data.version, definition: async () => undefined }

  return { profile, client }
}

test('armor meets combined goals, respects pinned pieces, exotic limits, energy and fragment penalties', () => {
  const { profile } = demo()
  const c = profile.itemComponents

  const rows = ['helmet', 'gauntlets', 'chest', 'legs', 'class item', 'helmet', 'chest'].map((slot, i) => {
    const itemId = String(i + 1)

    c.stats.data[itemId] = {
      stats: { 392767087: { value: i === 5 ? 5 : 20 }, 1735777505: { value: i === 5 ? 30 : 10 }, 1943323491: { value: 10 } },
    }
    return {
      itemId,
      slot,
      kind: 'armor',
      action: 'inventory',
      name: `piece ${itemId}`,
      rarity: i === 6 ? 'Exotic' : 'Legendary',
      energy: { energyCapacity: 10, energyUsed: 7 },
    }
  })

  c.sockets.data[6] = { sockets: [{ plugHash: 1980618587 }] }
  const health = { plugItemHash: 1180408010, canInsert: true }

  c.reusablePlugs.data[6] = { plugs: { 0: [health] } }
  const goals = { minimum: { Health: 95, Grenade: 70, Class: 50 }, retain: ['7'] }
  const solve = (extra = {}, fragments = []) => solveArmor(rows, profile, { ...goals, ...extra }, fragments)

  assert.equal(solve().metTargets, true)
  assert.deepEqual(solve().selection.sockets, [{ itemId: '6', socketIndex: 0, plugHash: 1180408010 }])
  assert.deepEqual(solve({}, [124726498]).gaps, [{ stat: 'Class', shortBy: 10 }])
  assert.equal(solve({ armorMods: false }).metTargets, false)
  assert.equal(solve({ exclude: ['6'] }).metTargets, false)
  const [key, hashes] = Object.entries(data.statSockets)[0]
  const group = key.split(':')[1]

  rows[5].itemHash = hashes[0]
  profile.profilePlugSets = { data: { plugs: { [group]: [{ ...health }] } } }
  delete c.reusablePlugs.data[6]
  assert.equal(solve().metTargets, true)
  c.reusablePlugs.data[6] = { plugs: { 0: [health] } }
  health.canInsert = false
  assert.equal(solve().metTargets, false)
  health.canInsert = true
  rows[5].energy.energyUsed = 8
  assert.equal(solve().metTargets, false)
  rows[5].rarity = 'Exotic'
  assert.ok(!solve().selection.itemIds.includes('6'))
  assert.match(solve({ retain: ['6', '7'] }).reason, /one exotic/)
  assert.match(solve({ exclude: ['7'] }).reason, /Retained/)
})

test('wishlist requires simultaneous socket choices, protects unknown coverage and prioritizes requested copy', async () => {
  const { client, profile } = demo()

  const itemHash = 391069235,
    hashes = [3525010810, 3796465595, 960810156, 3708227201]

  const c = profile.itemComponents

  for (const id of ['101', '102']) {
    profile.profileInventory.data.items.push({ itemHash, itemInstanceId: id, bucketHash: 1498876634 })
    c.sockets.data[id] = { sockets: hashes.map((plugHash) => ({ plugHash })) }
    c.reusablePlugs.data[id] = { plugs: {} }
  }

  const plugs = ownedPlugs(profile, '101').plugs

  assert.equal(wishlistMatch(itemHash, plugs, 'pve').matches.length, 4)
  assert.equal(
    wishlistMatch(
      itemHash,
      plugs.map((p) => ({ ...p, index: 0 })),
    ),
    null,
  )
  assert.equal(wishlistMatch(0, plugs), undefined)
  const query = { wishlistOnly: true, duplicatesOnly: true, limit: 1 }
  const result = await searchInventory(client, profile, query, '1')

  assert.equal(result.copies, 2)
  assert.equal(result.items.length, 1)
  assert.equal((await evaluateLoot(client, {}, { itemId: '102', limit: 1, offset: 0 })).items[0].itemId, '102')
  delete c.sockets.data[102]
  const partial = await searchInventory(client, profile, query, '1')

  assert.equal(partial.complete, false)
  assert.equal(partial.copies, 1)
})

test('audit distinguishes missing gear from partial coverage and counts shared items', async () => {
  const { profile, client } = demo()
  const items = ['11', '12', '13', '14', '15'].map((itemInstanceId) => ({ itemInstanceId }))

  profile.characterLoadouts.data[1].loadouts = [{ items }, { items }]
  const audit = async () => (await auditLoadouts(client, {}, '1')).slots[0]

  assert.deepEqual((await audit()).overlap, [{ slot: 2, sharedItems: 5 }])
  assert.equal((await audit()).issues.length, 5)
  delete profile.profileInventory
  assert.equal((await audit()).issues.length, 0)
  assert.equal((await audit()).unknown.length, 5)
})

test('journal separates hidden and unknown entries, scopes progress, orders closest titles, and distinguishes no index', () => {
  const { profile } = demo()

  const sample = {
    records: { 10: ['Active', 'triumph', 'Play', 1], 11: ['Hidden', 'triumph', '', 0], 12: ['Missing', 'triumph', '', 0] },
    titles: { 1: ['Far', 21, [10], 5, 'Far'], 2: ['Close', 22, [10], 3, 'Close'] },
    collections: {},
  }

  const progress = { state: 4, objectives: [{ progress: 2, completionValue: 3 }] }

  profile.profileRecords = {
    data: { records: { 10: { state: 1 }, 11: { state: 16 }, 21: { state: 4, objectives: [{ progress: 1 }] }, 22: progress } },
  }
  profile.characterRecords = { data: { 1: { records: { 10: progress } } } }
  const read = (kind) => journal(profile, { kind, limit: 1, offset: 0 }, sample)

  assert.equal(read('title').items[0].name, 'Close')
  assert.equal(read('title').nextOffset, 1)
  const r = read('triumph')

  assert.equal(r.items[0].counts[0].remaining, 1)
  assert.deepEqual([r.hidden, r.unknown, r.completed, r.complete], [1, 1, 0, false])
  assert.match(read('seasonal').unavailable, /No records/)
})

test('quest path resolves an uninstanced active quest before the other matching chains', async () => {
  const { profile, client } = demo()
  const [name, hashes] = Object.values(data.quests).find(([, steps]) => steps.length > 2)

  profile.characterInventories.data[1].items = [{ itemHash: hashes[1] }]
  profile.characterProgressions = { data: { 1: { uninstancedItemObjectives: { [hashes[1]]: [{ progress: 2, completionValue: 5 }] } } } }
  const r = await questPath(client, {}, { query: name, limit: 3, offset: 0 })

  assert.equal(r.currentStep, 2)
  assert.equal(r.steps[1].counts[0].remaining, 3)
})

test('four-column positions are labels only and respect the end of the fifth row', () => {
  assert.deepEqual(
    [1, 5, 9, 13, 17].map((n) => elementPosition(n).element),
    ['Solar', 'Arc', 'Void', 'Stasis', 'Strand'],
  )
  assert.deepEqual(elementPosition(16), { row: 4, column: 4, element: 'Stasis', role: 'PvP, fourth or Prismatic' })
  assert.equal(elementPosition(20).column, 4)
  assert.equal(elementPosition(21), undefined)
})

test('competitive comparisons report item types and real trigger text, and require the matching grenade', async () => {
  const { client, profile } = demo()

  profile.characters.data[1] = { ...character, classType: 1 }
  const items = profile.characterEquipment.data[1].items

  const add = (itemHash, plugs = []) => {
    const itemInstanceId = String(items.length + 1)

    items.push({ itemHash, bucketHash: catalog.gear[itemHash][3], itemInstanceId })
    profile.itemComponents.sockets.data[itemInstanceId] = { sockets: plugs.map((plugHash) => ({ plugHash })) }
    return itemInstanceId
  }

  const sub = add(873720784, [1399216])

  add(2169905051)
  for (const bucket of [3448274439, 14239492, 20886954, 1585787867])
    add(
      +Object.keys(catalog.gear).find(
        (h) => catalog.gear[h][3] === bucket && catalog.gear[h][4] === 'Legendary' && catalog.gear[h][5] === 1,
      ),
    )
  add(2223968549)
  add(491078457, [1134488199, 3846229553])
  add(1479562935)
  client.definition = async () => ({ itemType: 16 })
  client.item = async (_, id) => ({ sockets: { data: profile.itemComponents.sockets.data[id] } })
  const compare = () => compareBuilds(client, {}, { characterId: '1', goal: 'balanced', activity: 'Crucible', limit: 1, armorMods: false })
  const r = await compare()

  assert.equal(r.mode, 'pvp')
  assert.equal(r.options[0].anchor, 'Renewal Grasps')
  const item = r.options[0].gear.find((g) => g.name === 'Positive Outlook')

  assert.equal(item.type, 'Auto Rifle')
  assert.match(item.traitEffects.find((t) => t.name === 'Vanguard Determination').effect, /final blows/i)
  profile.itemComponents.sockets.data[sub].sockets = []
  assert.ok((await compare()).rejected.some((a) => a.name === 'Renewal Grasps'))
  const mods = preferences('trials', 'Void', 'Arc', 'Stasis')

  assert.ok(mods.includes('Void Targeting') && mods.includes('Unflinching Stasis Aim'))
  assert.ok(!mods.some((m) => /Finder|Resistance|Concussive|Ashes to Assets/.test(m)))
  assert.ok(preferences('nightfall', 'Void').includes('Heavy Ammo Finder'))
})
