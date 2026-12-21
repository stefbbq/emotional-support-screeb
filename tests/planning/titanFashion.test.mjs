import { test } from 'node:test'
import assert from 'node:assert/strict'

import { setBuildSockets } from '../../src/application/execution/changeSockets.ts'
import { inspectItem } from '../../src/application/planning/sockets.ts'
import { fashion } from '../../src/application/planning/fashion.ts'
import { catalogVersion } from '../../src/domain/inventory/catalog.ts'

const isolation = 3192552689,
  empty = 2111549310

test('Titan Strand shared unlock is available in socket 11, never in disabled socket 12', async () => {
  const item = { itemInstanceId: '9', itemHash: 242419885, bucketHash: 3284755031 }
  const sockets = Array.from({ length: 13 }, (_, i) => ({ plugHash: i >= 11 ? empty : 0, isEnabled: i !== 12, isVisible: true }))
  const def = { itemType: 16, classType: 0, sockets: { socketEntries: sockets.map(() => ({ reusablePlugSetHash: 88 })) } }

  const profile = {
    characters: { data: { 1: { classType: 0 } } },
    characterEquipment: { data: { 1: { items: [item] } } },
    characterPlugSets: { data: { 1: { plugs: { 88: [{ plugItemHash: isolation, canInsert: true }] } } } },
  }

  const details = { item: { data: item }, sockets: { data: { sockets } } }

  const client = {
    item: async () => details,
    profile: async () => profile,
    definition: async () => def,
    request: () => assert.fail('Unexpected mutation'),
  }

  const attempt = (socketIndex, preview = true) =>
    setBuildSockets(client, {}, '1', [{ itemId: '9', socketIndex, plugHash: isolation }], preview)

  assert.equal((await attempt(11)).ready, true)
  const invalid = await attempt(12, false)

  assert.equal(invalid.ready, false)
  assert.equal(invalid.problems[0].alternative.socketIndex, 11)
  assert.match(invalid.problems[0].reason, /Thread of Isolation/)
  const inspected = await inspectItem(client, def, details, profile, '1', { socketIndex: 12, offset: 0, limit: 20 })

  assert.equal(inspected.options.find((o) => o.plugHash === isolation).canInsert, false)
  sockets[9].plugHash = isolation
  assert.match((await attempt(11)).problems[0].reason, /another socket/)
})

test('Titan mark and greaves use consistent profile cosmetics even when individual reads are unavailable', async () => {
  const rows = [
    { itemHash: 2880957884, itemInstanceId: '8', bucketHash: 1585787867 },
    { itemHash: 1689821714, itemInstanceId: '7', bucketHash: 20886954 },
  ]

  const sockets = Array.from({ length: 5 }, (_, i) => ({ plugHash: i === 4 ? 4248210736 : 0, isEnabled: true, isVisible: true }))

  const profile = {
    characters: { data: { 1: { classType: 0 } } },
    characterEquipment: { data: { 1: { items: rows } } },
    profileInventory: { data: { items: [] } },
    characterInventories: { data: { 1: { items: [] } } },
    profilePlugSets: { data: { plugs: { 236342179: [{ plugItemHash: 1066982989, canInsert: true }] } } },
    itemComponents: {
      sockets: { data: { 7: { sockets }, 8: { sockets } } },
      reusablePlugs: { data: { 7: { plugs: {} }, 8: { plugs: {} } } },
    },
  }

  const client = {
    profile: async () => profile,
    membership: async () => ({}),
    catalogVersion: async () => catalogVersion,
    definition: async () => assert.fail('Expected version-matched definition'),
    item: async () => assert.fail('Expected profile sockets'),
  }

  const run = () => fashion(client, { readLooks: async () => [] }, { action: 'preview', characterId: '1', shader: 1066982989 })
  const look = await run()

  assert.equal(look.ready, true)
  assert.deepEqual(look.changes.map((c) => c.itemId).sort(), ['7', '8'])
  delete profile.itemComponents.reusablePlugs.data[7]
  let attempts = 0

  client.item = async (_, id) => {
    assert.equal(id, '7')
    if (++attempts === 1) return {}
    return { item: { data: rows[1] }, sockets: { data: { sockets } } }
  }

  assert.equal((await run()).ready, true)
  assert.equal(attempts, 2)
})
