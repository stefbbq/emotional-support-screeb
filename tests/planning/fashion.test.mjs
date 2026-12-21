import { test } from 'node:test'
import assert from 'node:assert/strict'

import { fashion } from '../../src/application/planning/fashion.ts'
import { planBuildSockets } from '../../src/application/execution/planSockets.ts'

const shader = 2653012761,
  leather = 1335424935,
  ornament = 2014814167,
  empty = 702981643

const fixture = () => {
  const piece = { itemInstanceId: '100', itemHash: 500, bucketHash: 3448274439 }
  const vault = { ...piece, itemInstanceId: '101', bucketHash: 138197802 }
  const socket = { plugHash: leather, isEnabled: true, isVisible: true }

  const profile = {
    characters: { data: { 1: { classType: 2 } } },
    profileInventory: { data: { items: [vault] } },
    characterEquipment: { data: { 1: { items: [piece] } } },
    characterInventories: { data: { 1: { items: [] } } },
    profilePlugSets: { data: { plugs: { 11: [{ plugItemHash: shader, canInsert: true }] } } },
    characterPlugSets: { data: { 1: { plugs: { 12: [{ plugItemHash: ornament, canInsert: true }] } } } },
  }

  const def = {
    itemType: 2,
    classType: 2,
    inventory: { bucketTypeHash: 3448274439 },
    sockets: {
      socketEntries: [{ reusablePlugSetHash: 11, reusablePlugItems: [{ plugItemHash: 2325217837 }] }, { reusablePlugSetHash: 12 }],
    },
  }

  const client = {
    membership: async () => ({}),
    profile: async () => profile,
    definition: async () => def,
    item: async (_, id) => ({
      item: { data: id === '101' ? vault : piece },
      sockets: { data: { sockets: [socket, { plugHash: empty, isEnabled: true }] } },
    }),
  }

  let looks = []

  const store = {
    readLooks: async () => looks,
    saveLooks: async (value) => {
      looks = value
    },
  }

  const apply = async () => assert.fail('Unexpected write')
  const run = (args = {}) => fashion(client, store, { characterId: '1', action: 'preview', offset: 0, limit: 10, ...args }, apply)

  return { profile, client, socket, run, piece }
}

test('fashion resolves shared account and character options, excludes fixed-only and failed plugs', async () => {
  const { run, profile, client } = fixture()

  assert.equal((await run({ action: 'options', limit: 1 })).nextOffset, 1)
  const look = await run({ goal: 'black cowboy' })

  assert.equal(look.outfit.helmet.ornament, ornament)
  assert.equal((await run({ shader: 2325217837 })).ready, false)
  const option = profile.profilePlugSets.data.plugs[11][0]

  option.insertFailIndexes = [1]
  assert.equal((await run({ shader })).ready, false)
  option.insertFailIndexes = []
  option.canInsert = false
  assert.equal((await run({ shader })).ready, false)

  for (const plugHash of [2325217837, shader]) {
    const plan = await planBuildSockets(client, {}, '1', [{ itemId: '100', socketIndex: 0, plugHash }], profile)

    assert.equal(plan.ready, false)
    assert.match(plan.problems[0].reason, /cosmetic/)
  }
})

test('outfits follow slots over item swaps and keep matching selections in future queue builds', async () => {
  const { run, piece, socket } = fixture()

  assert.equal((await run({ action: 'save', name: 'Night', shader })).saved, 'Night')
  const first = await run({ preset: 'Night' })

  assert.equal(first.changes[0].itemId, '100')
  const alt = await run({ preset: 'Night', armorIds: ['101'] })

  assert.equal(alt.approval, undefined)
  assert.equal(alt.sockets[0].itemId, '101')
  await assert.rejects(run({ action: 'apply', preset: 'Night', armorIds: ['101'], approval: first.approval }), /Preview/)
  piece.itemInstanceId = '102'
  await assert.rejects(run({ action: 'apply', preset: 'Night', approval: first.approval }), /Preview/)
  socket.plugHash = shader
  const recalled = await run({ preset: 'Night' })

  assert.equal(recalled.changes.length, 0)
  assert.equal(recalled.sockets[0].itemId, '102')
  await run({ action: 'save', name: 'NIGHT', overwrite: true })
  assert.deepEqual((await run({ action: 'list' })).presets, ['NIGHT'])
})

test('fashion rejects stale profiles, wrong sockets and mismatched classes before approval', async () => {
  const { run, profile } = fixture()

  assert.equal((await run({ pieces: { legs: { shader } } })).ready, false)
  assert.equal((await run({ pieces: { helmet: { shader: ornament } } })).ready, false)
  assert.equal((await run({ goal: 'nothing like this exists' })).ready, false)
  profile.characters.data[1].classType = 0
  await assert.rejects(run(), /compatible/)
  profile.characters.data[1].classType = 2
  profile.itemComponents = { sockets: { data: { 100: { sockets: [{ plugHash: shader }] } } } }
  await assert.rejects(run(), /disagree/)
})

test('a queued shader fallback requires an explicit exact alternative and never replaces a fragment or an uncertain insert', async () => {
  const { useApprovedShader } = await import('../../src/application/queue/stepBatch.ts')
  const failed = { itemId: '100', socketIndex: 0, plugHash: shader, error: 'refused' }
  const op = { selection: { sockets: [{ ...failed }] }, writes: {} }

  assert.equal(useApprovedShader(op, failed), false)
  op.selection.sockets[0].fallbackShader = leather
  op.writes['socket:100:0'] = 'sent'
  assert.equal(useApprovedShader(op, failed), false)
  delete op.writes['socket:100:0']
  assert.equal(useApprovedShader(op, { ...failed, itemId: '101' }), false)
  assert.equal(useApprovedShader(op, failed), true)
  assert.equal(op.selection.sockets[0].plugHash, leather)
  assert.equal(op.shaderSwaps[0].reason, 'refused')
  assert.equal(useApprovedShader(op, failed), false)
  op.selection.sockets[0] = { ...failed, plugHash: 502, fallbackShader: shader }
  assert.equal(useApprovedShader(op, { ...failed, plugHash: 502 }), false)
})
