import test from 'node:test'
import assert from 'node:assert/strict'

import catalog from '../../src/domain/inventory/catalog.json' with { type: 'json' }
import { design } from '../../src/application/planning/design.ts'
import { planningDefinition } from '../../src/domain/inventory/catalog.ts'
import { diverseTrios } from '../../src/domain/builds/ranking.ts'
import { snapshot } from '../../src/application/planning/snapshot.ts'
import { buckets, member } from '../support/account.mjs'

const fixture = () => {
  const equipped = [],
    bag = [],
    vault = [],
    sockets = {},
    instances = {},
    reusable = {}

  const gear = Object.entries(catalog.gear)
  const items = (name) => Number(gear.find(([, g]) => g[0] === name)?.[0])
  const plug = (name) => Number(Object.keys(catalog.plugs).find((h) => catalog.plugs[h][0] === name))
  let serial = 0

  const add = (name, dest = vault, power = 475, active = []) => {
    const hash = typeof name === 'number' ? name : items(name)
    const def = planningDefinition(hash)

    assert.ok(def, `fixture item ${name}`)
    const id = String(++serial)

    dest.push({ itemInstanceId: id, itemHash: hash, bucketHash: dest === vault ? 138197802 : def.inventory.bucketTypeHash })
    sockets[id] = { sockets: active.map((plugHash) => ({ plugHash, isEnabled: true, isVisible: true })) }
    instances[id] = { primaryStat: { value: power }, ...(def.itemType === 2 ? { energy: { energyCapacity: 10, energyUsed: 0 } } : {}) }
    reusable[id] = { plugs: {} }
    return id
  }

  const profile = {
    characters: { data: { 1: { characterId: '1', classType: 0 } } },
    profileInventory: { data: { items: vault } },
    characterInventories: { data: { 1: { items: bag } } },
    characterEquipment: { data: { 1: { items: equipped } } },
    itemComponents: {
      instances: { data: instances },
      sockets: { data: sockets },
      reusablePlugs: { data: reusable },
    },
    characterLoadouts: { data: { 1: { loadouts: Array.from({ length: 20 }, () => ({ items: [] })) } } },
  }

  const reads = { profile: 0, item: 0, definition: 0 }

  const client = {
    profile: async () => {
      reads.profile++
      return profile
    },
    catalogVersion: async () => catalog.version,
    item: async () => {
      reads.item++
      return {}
    },
    definition: async () => {
      reads.definition++
      return undefined
    },
  }

  const armor = []

  for (const bucket of buckets.slice(3, 8)) {
    const hash = Number(gear.find(([, g]) => g[3] === bucket && g[4] === 'Legendary' && g[5] === 0)[0])

    armor.push(add(hash, equipped))
  }

  add('Sunbreaker', equipped, 0, [plug('Sol Invictus')])
  const sniper = add('Conspiracy Honed', equipped, 485, [plug('Firefly')])
  const sunshot = add('Sunshot', equipped)

  add('Love and Death', equipped)
  const boots = add('Phoenix Cradle', vault, 10, [17059913])
  const helm = add('Loreley Splendor Helm')
  const run = (requests, preferences = {}) => design(client, member, '1', requests, 'design', preferences)

  return { add, armor, boots, helm, sniper, sunshot, vault, bag, sockets, instances, reusable, client, run, reads, gear, plug }
}

test('prefer ready gear over an underpowered support Exotic and honor exact locks', async () => {
  const { run, boots, helm, instances, sunshot, add } = fixture()
  const goal = { goal: 'support', subclass: 'Solar', preferred: ['Phoenix Cradle'] }
  const ready = await run([goal])

  assert.ok(ready.builds[0].itemIds.includes(helm))
  assert.ok(!ready.builds[0].itemIds.includes(boots))
  assert.deepEqual(ready.options[0].unmet, ['Phoenix Cradle'])
  const locked = await run([{ ...goal, required: [boots] }])

  assert.ok(locked.builds[0].itemIds.includes(boots))
  assert.ok(locked.options[0].warnings.some((w) => w.includes('10 Power')))
  instances[sunshot].primaryStat.value = 10
  const primary = add('Positive Outlook')
  const pvp = await run([{ subclass: 'Solar', activity: 'Trials', preferred: ['Sunshot'] }], { exoticWeapons: true })

  assert.ok(pvp.builds[0].itemIds.includes(primary))
  assert.ok(!pvp.builds[0].itemIds.includes(sunshot))
  assert.ok((await run([{ ...goal, required: [sunshot] }])).builds[0].itemIds.includes(sunshot))
})

test('avoid legacy armor for equivalent slots, keep a required roll and accept small Power differences', async () => {
  const { run, armor, sockets, instances, gear, add } = fixture()

  sockets[armor[2]].sockets = [{ plugHash: 17059913, isEnabled: true }]
  const replacement = add(+gear.find(([, g]) => g[3] === buckets[5] && g[4] === 'Legendary' && g[5] === 0)[0])

  instances[replacement].primaryStat.value = 465
  const best = await run([{ subclass: 'Solar' }])

  assert.ok(best.builds[0].itemIds.includes(replacement))
  const forced = await run([{ subclass: 'Solar', required: [armor[2]] }])

  assert.ok(forced.builds[0].itemIds.includes(armor[2]))
  assert.ok(forced.options[0].warnings.some((w) => w.includes('Armor 2.0')))
})

test('a full cold grid varies all three weapons and reads profile components once', async (t) => {
  const { run, gear, reads, add, bag, sniper, plug } = fixture()

  for (const name of ['Striker', 'Sentinel', 'Behemoth', 'Berserker']) add(name, bag, 0)

  for (const [slot, ammo, tier] of [
    [0, 2, 'Legendary'],
    [1, 1, 'Exotic'],
    [2, 3, 'Legendary'],
  ]) {
    const names = new Set()

    for (const [h, g] of gear) {
      if (g[3] !== buckets[slot] || g[4] !== tier || g[6] !== ammo || !g[0] || names.has(g[0])) continue
      names.add(g[0])
      add(+h, undefined, 472)
      if (names.size === 20) break
    }
  }

  for (let i = 0; i < 10; i++) add('Conspiracy Honed', undefined, 477, [plug('Firefly')])

  const grid = Array.from({ length: 20 }, (_, i) => ({
    slot: i + 1,
    subclass: ['Solar', 'Arc', 'Void', 'Stasis', 'Strand'][Math.floor(i / 4)],
    required: i === 19 ? [sniper] : [],
    role: i % 4 === 3 ? 'PvP' : 'primary',
  }))

  const result = await run(grid, { variety: true, exoticWeapons: true, explosivePve: true })

  assert.deepEqual(result.gaps, [])
  assert.deepEqual(reads, { profile: 1, item: 0, definition: 0 })
  assert.ok(result.nextBuilds[9].itemIds.includes(sniper))
  const counts = [0, 1, 2].map((i) => new Set(result.options.map((o) => o.weapons[i])).size)
  const repeats = result.options.filter((o) => o.weapons[0] === 'Conspiracy Honed').length

  t.diagnostic(JSON.stringify({ counts, repeats, reads }))
  assert.ok(counts.every((n) => n >= 6))
  assert.ok(repeats <= 5)
  assert.ok(result.options.every((o) => !o.warnings.some((w) => w.includes('10 Power'))))
})

test('bound live definition and item fallback even when the manifest changed', async () => {
  const { client, reads } = fixture()

  client.catalogVersion = async () => 'changed'
  const ctx = await snapshot(client, member, '1')

  for (let i = 0; i < 80; i++) {
    await ctx.client.definition('DestinyInventoryItemDefinition', i)
    await ctx.client.item(member, String(i), [305, 310])
  }

  assert.ok(reads.item + reads.definition <= 34)
  assert.ok(ctx.usage.omitted > 0)
  assert.deepEqual(await ctx.client.item(member, '79', [305]), {})
})

test('diversity considers a new kinetic beyond the top sixteen without forcing weak alternatives', () => {
  const flat = Array.from({ length: 30 }, (_, i) => ({ score: 100 - i / 20, models: ['A', `B${i}`, `C${i}`] }))
  const alternate = { score: 78, models: ['D', 'E', 'F'] }
  const weak = { score: 50, models: ['X', 'Y', 'Z'] }
  const options = diverseTrios([...flat, alternate, weak], new Map([['A', 3]]), 5)

  assert.ok(options.includes(alternate))
  assert.ok(!options.includes(weak))
})
