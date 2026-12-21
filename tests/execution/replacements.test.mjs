import test from 'node:test'
import assert from 'node:assert/strict'

import { account, member } from '../support/account.mjs'
import { simulator } from '../support/bungie.mjs'
import { stepBatch } from '../../src/application/queue/stepBatch.ts'
import { receipt } from '../../src/application/queue/receipt.ts'
import { previewBatch } from '../../src/application/queue/previewBatch.ts'
import { equipCarried, equipSelection } from '../../src/application/execution/direct.ts'

const fixture = (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') })
  const data = account({ veteran: true })
  const { state, definitions, add } = data
  const [hung, second] = state.worn[1]
  const old = state.worn[3][5]

  definitions.get(hung.itemHash).displayProperties.name = 'Hung Jury SR4'
  definitions.get(old.itemHash).inventory.tierTypeName = 'Exotic'

  const phoenix = add(6, state.carried[3], 801, 0),
    plate = add(5, state.carried[3], 802, 0)

  definitions.get(801).inventory.tierTypeName = 'Exotic'
  definitions.get(801).displayProperties.name = 'Phoenix Cradle'
  definitions.get(802).displayProperties.name = 'Crystocrene Plate'
  const spare = add(0, state.carried[1], 803)

  state.slots[3][0] = { items: [old], nameHash: 2738852079, colorHash: 1693821591, iconHash: 814121290 }
  const sim = simulator(data, 42, (ms) => t.mock.timers.tick(ms), { maxLag: 0 })
  const db = new Map()
  const store = { getPlan: async (id) => structuredClone(db.get(id)), storePlan: async (id, v) => db.set(id, structuredClone(v)) }
  const build = { itemIds: [hung.itemInstanceId, phoenix], slot: 1, sockets: [], overwrite: true }

  return { sim, store, build, spare, state, hung, second, old, phoenix, plate }
}

test('collection releases Hung Jury on Hunter, equips a Legendary chest before Phoenix Cradle and restyles Titan slot 1', async (t) => {
  const { sim, store, build, spare, state, hung, old, plate, phoenix } = fixture(t)
  const { batch, previews } = await previewBatch(sim.connect(), member, '3', [build, { ...build, slot: 2, overwrite: false }], 1, store)

  assert.equal(previews[0].sourceChanges[0].replacementId, spare)
  assert.deepEqual(previews[1].sourceChanges, [])
  assert.deepEqual(previews[0].substitutions, [{ equippedId: old.itemInstanceId, replacementId: plate }])
  assert.deepEqual(previews[0].releaseFirst, [plate])
  assert.equal(sim.commits.length, 0)
  batch.status = 'running'
  for (let i = 0; i < 10 && batch.status === 'running'; i++) await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(state.worn[1][0].itemInstanceId, spare)
  assert.equal(receipt(batch).sourceChanges[0].replacementId, spare)

  for (const row of state.slots[3].slice(0, 2)) {
    assert.deepEqual([row.nameHash, row.colorHash, row.iconHash], [2755629636, 1693821585, 1143786719])
    for (const id of [hung.itemInstanceId, plate, phoenix]) assert.ok(row.items.some((i) => i.itemInstanceId === id))
  }
})

test('direct equip releases two carried replacements together and verifies destination', async (t) => {
  const { sim, store, build, second, state, spare, plate } = fixture(t)
  const args = { characterId: '3', itemIds: [...build.itemIds, second.itemInstanceId] }
  const preview = await equipSelection(sim.connect(), store, { ...args, preview: true })

  assert.equal(preview.sourceChanges.length, 2)
  assert.equal(sim.commits.length, 0)
  const result = await equipCarried(sim.connect(), store, args)

  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(state.worn[1][0].itemInstanceId, spare)
  assert.equal(state.worn[3][5].itemInstanceId, plate)
})

test('two explicit Exotic requests or a protected only substitute leave both characters alone', async (t) => {
  const { sim, store, build, old, spare, state } = fixture(t)

  for (const [ids, keep] of [
    [[...build.itemIds, old.itemInstanceId], []],
    [build.itemIds, [spare, ...state.vault.map((i) => i.itemInstanceId)]],
  ]) {
    await assert.rejects(previewBatch(sim.connect(), member, '3', [{ ...build, itemIds: ids }], 1, store, keep))
    assert.equal(sim.commits.length, 0)
  }
})

test('a spare from the vault can release a weapon when the other character carries no substitute', async (t) => {
  const { sim, store, build, state, spare, hung } = fixture(t)

  sim.external((s) => {
    s.carried[1] = s.carried[1].filter((i) => i.itemInstanceId !== spare)
  })
  const { batch, previews } = await previewBatch(sim.connect(), member, '3', [build], 1, store)
  const swap = previews[0].sourceChanges[0]

  assert.equal(swap.vaultSource, '1')
  batch.status = 'running'
  for (let i = 0; i < 10 && batch.status === 'running'; i++) await stepBatch(batch, sim.connect(), store)
  assert.equal(batch.status, 'completed', batch.reason)
  assert.equal(state.worn[1][0].itemInstanceId, swap.replacementId)
  assert.equal(state.worn[3][0].itemInstanceId, hung.itemInstanceId)
})
