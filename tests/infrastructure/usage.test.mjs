import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

import { expireUsage, forgetPlayer, playerKey, recordCall, usageReport } from '../../src/infrastructure/storage/usage.ts'
import { country, platform, toolName } from '../../src/application/usage/calls.ts'
import { clientHint, toolFailed } from '../../src/interfaces/mcp/usage.ts'

test('only known clients, network countries and registered tools are reported', async () => {
  assert.equal(platform('private laptop', 'codex_cli_rs/7'), 'Codex')
  assert.equal(platform('Claude-Code'), 'Claude Code')
  assert.equal(platform('unknown user-contributed text'), 'Unknown')
  assert.equal(clientHint({ 'io.modelcontextprotocol/clientInfo': { name: 'Gemini CLI' } }), 'Gemini')
  for (const value of [null, 'XX', '127.0.0.1', 'CA/Toronto', 'ZZ']) assert.equal(country(value), 'Unknown')
  assert.equal(country('CA'), 'CA')
  assert.equal(toolName('player-provided-label'), undefined)
  assert.equal(toolName('guardian_inspect'), 'guardian_inspect')
  assert.equal(await toolFailed(Response.json({ error: { code: 5 } })), true)
  assert.equal(await toolFailed(Response.json({ result: { isError: true } })), true)
  assert.equal(await toolFailed(Response.json({ result: { content: [{ text: 'paused' }] } })), false)
})

test('usage windows deduplicate players across days and clients, rotate labels, expire and delete', async (t) => {
  const db = new DatabaseSync(':memory:')

  t.after(() => db.close())
  let alarm = null

  const storage = {
    sql: {
      exec(query, ...args) {
        const rows = db
          .prepare(query)
          .all(...args)
          .map((row) => ({ ...row }))

        return { one: () => rows[0], toArray: () => rows }
      },
    },
    getAlarm: () => alarm,
    setAlarm: (at) => (alarm = at),
  }

  const key = 'demo-key',
    actor = playerKey(key, 'private-account-id'),
    second = playerKey(key, 'another')

  const day = 86400000,
    now = Date.UTC(2026, 11, 31, 12)

  const call = { tool: 'get_gear', ms: 500, failed: false, platform: 'Claude', country: 'CA' }

  await recordCall(storage, actor, call, now - 12 * day)
  await recordCall(storage, actor, call, now)
  await recordCall(storage, actor, { ...call, platform: 'ChatGPT', country: 'US' }, now)
  await recordCall(storage, second, { ...call, failed: true }, now)
  const week = usageReport(storage, key, 7, now)

  assert.deepEqual(week.totals, { calls: 3, errors: 1, ms: 1500, players: 2 })
  assert.equal(week.countries.length, 2)
  assert.equal(week.platforms.length, 2)
  assert.equal(week.tools[0].players, 2)
  assert.ok(!JSON.stringify(week).includes(actor))
  const fortnight = usageReport(storage, key, 14, now)

  assert.equal(fortnight.totals.calls, 4)
  assert.equal(fortnight.people[0].days, 2)
  assert.notEqual(fortnight.people[0].label, usageReport(storage, key, 14, now + day).people[0].label)
  forgetPlayer(storage, second)
  assert.equal(usageReport(storage, key, 14, now).totals.players, 1)
  await expireUsage(storage, now + 18 * day)
  assert.equal(db.prepare('SELECT count(*) n FROM usage').get().n, 2)
  await expireUsage(storage, now + 30 * day)
  assert.equal(db.prepare('SELECT count(*) n FROM usage').get().n, 0)
})
