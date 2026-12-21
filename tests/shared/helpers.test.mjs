import { test } from 'node:test'
import assert from 'node:assert/strict'

import { digest, fingerprint, hex, siteOrigin } from '../../src/shared/runtime.ts'
import { fold, matches, normalize } from '../../src/shared/text.ts'
import { nextOffset, page, pageOf } from '../../src/shared/paging.ts'
import { armorSlots, exotic, transferBlocked, usableId, weaponSlots } from '../../src/domain/inventory/inventory.ts'

test('text helpers ignore case and apostrophe style', () => {
  assert.equal(fold('Hunter’s Trace'), "hunter's trace")
  assert.equal(fold(' Padded '), ' padded ')
  assert.equal(fold(undefined), undefined)

  assert.equal(normalize('  Hunter’s Trace '), "hunter's trace")
  assert.equal(normalize(undefined), '')

  assert.equal(matches('The Hunter’s Trace', "hunter's"), true)
  assert.equal(matches('The Hunter’s Trace', 'warlock'), false)
  assert.equal(matches('anything', undefined), true)
  assert.equal(matches('anything', ''), true)
})

test('paging returns a window and the offset of the next one', () => {
  const rows = ['a', 'b', 'c', 'd', 'e']

  assert.deepEqual(pageOf(rows, { offset: 1, limit: 2 }), ['b', 'c'])
  assert.deepEqual(pageOf(rows, { offset: 4, limit: 2 }), ['e'])
  assert.deepEqual(pageOf(rows, { offset: 9, limit: 2 }), [])

  assert.equal(nextOffset(5, { offset: 1, limit: 2 }), 3)
  assert.equal(nextOffset(5, { offset: 3, limit: 2 }), null)
  assert.equal(nextOffset(5, { offset: 4, limit: 2 }), null)
  assert.equal(nextOffset(0, { offset: 0, limit: 2 }), null)

  assert.deepEqual(page(rows, { offset: 2, limit: 2 }), { total: 5, items: ['c', 'd'], nextOffset: 4 })
  assert.deepEqual(page(rows, { offset: 4, limit: 2 }), { total: 5, items: ['e'], nextOffset: null })
})

test('a fingerprint is stable, URL-safe and specific to the value', async () => {
  const value = ['member', { slot: 'helmet' }, 3]
  const first = await fingerprint(value)

  assert.equal(first, await fingerprint(structuredClone(value)))
  assert.notEqual(first, await fingerprint(['member', { slot: 'helmet' }, 4]))
  assert.match(first, /^[\w-]{43}$/)
  assert.equal(first, Buffer.from(await digest(value)).toString('base64url'))
  // SHA-256 of the JSON text `"abc"`, quotes included.
  assert.equal(hex(await digest('abc')), '6cc43f858fbb763301637b5af970e2a46b46f461f27e5a0f41e009c59b827b25')
})

test('the site origin drops the path of the published address', () => {
  assert.equal(siteOrigin({ MCP_RESOURCE: 'https://screeb.example/mcp' }), 'https://screeb.example')
})

test('gear helpers read rarity, transfer status and instance ids', () => {
  assert.deepEqual([...weaponSlots, ...armorSlots], ['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item'])

  assert.equal(exotic({ rarity: 'Exotic' }), true)
  assert.equal(exotic({ rarity: 'Legendary' }), false)
  assert.equal(exotic({}), false)

  assert.equal(transferBlocked({}), false)
  assert.equal(transferBlocked({ transferStatus: 0 }), false)
  assert.equal(transferBlocked({ transferStatus: 1 }), true)
  assert.equal(transferBlocked({ transferStatus: 2 }), true)

  assert.equal(usableId('6917529'), true)
  assert.equal(usableId('0'), false)
  assert.equal(usableId(undefined), false)
})
