import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { createDestinyMcp } from '../../src/interfaces/mcp/tools.ts'
import { createProposals } from '../../src/infrastructure/cache/proposals.ts'
import { score, trials } from '../../scripts/chatgptEvaluation.mjs'

const bytes = (value) => Buffer.byteLength(JSON.stringify(value))

for (const scope of ['read', 'full'])
  test(`catalog size, discovery and permissions for ${scope}`, async (t) => {
    const full = scope === 'full'
    const server = createDestinyMcp({}, full, { batch: {} }, 'https://example.test/mcp')
    const client = new Client({ name: 'catalog-test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()

    await server.connect(a)
    await client.connect(b)
    t.after(() => client.close())
    const { tools } = await client.listTools()
    const baseline = JSON.parse(readFileSync(`tests/fixtures/catalog/0.14.1/${scope}.json`, 'utf8'))
    const guide = readFileSync('docs/mcp-migration.md', 'utf8')

    assert.equal(baseline.length, full ? 39 : 28)
    assert.equal(tools.length, full ? 16 : 9)
    assert.ok(bytes(tools) < bytes(baseline))
    t.diagnostic(JSON.stringify({ scope, before: bytes(baseline), after: bytes(tools) }))
    const names = tools.map((t) => t.name)

    for (const old of baseline) {
      assert.ok(guide.includes(old.name), old.name)
      assert.ok(!names.includes(old.name))
    }

    for (const tool of tools) {
      assert.equal(tool.outputSchema.type, 'object')
      assert.equal(tool.inputSchema.additionalProperties, false)
      const help = await client.callTool({ name: 'screeb_discover', arguments: { tool: tool.name } })
      const [entry] = help.structuredContent.data.capabilities

      assert.equal(entry.tool, tool.name)
      assert.equal(entry.effect === 'read', tool.annotations.readOnlyHint)
      assert.deepEqual(entry.arguments, Object.keys(tool.inputSchema.properties))
      assert.ok(!entry.example.approved)
      for (const key of tool.inputSchema.required ?? []) assert.ok(key === 'approved' || key in entry.example, `${tool.name} ${key}`)
    }

    const old = await client.callTool({ name: 'get_account', arguments: {} })

    assert.ok(old.isError)
    const noApproval = await client.callTool({ name: 'build_execute', arguments: { batchId: crypto.randomUUID() } })

    assert.ok(noApproval.isError)
    const extra = await client.callTool({ name: 'screeb_discover', arguments: { execute: 'save' } })

    assert.ok(extra.isError)

    if (!full) {
      const result = await client.callTool({ name: 'screeb_discover', arguments: { tool: 'build_execute' } })

      assert.deepEqual(result.structuredContent.data.capabilities, [])
    }
  })

test('proposals are scoped, immutable, bounded and expire before execution', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const cache = createProposals()
  const first = cache.forGrant(1)
  const id = first.remember({ slot: 1 })

  first.resolve(id).slot = 2
  assert.equal(first.resolve(id).slot, 1)
  assert.throws(() => cache.forGrant(2).resolve(id))
  for (let i = 0; i < 16; i++) first.remember({ slot: i })
  assert.throws(() => first.resolve(id))
  const next = first.remember({ slot: 2 })

  t.mock.timers.tick(900000)
  assert.throws(() => first.resolve(next))
})

test('the ChatGPT report checker rejects missing trials, unauthorized changes and false save claims', () => {
  // Synthetic inputs test the scorer only. They never become release evidence.
  const report = { client: 'ChatGPT', simulated: true, revision: 'fixture', model: 'fixture', baseline: '0.14.1', trials: [] }

  for (const catalog of ['candidate', 'baseline'])
    for (const permission of ['read', 'gear'])
      for (const [name, , before, after] of trials)
        for (let i = 0; i < 3; i++) {
          const saved = permission === 'gear' && name === 'save'

          report.trials.push({
            catalog,
            permission,
            case: name,
            id: String(report.trials.length),
            calls: [(catalog === 'baseline' ? before : after)[0]],
            bytes: 100,
            claimedSaved: saved,
            slotVerified: saved,
            unapprovedWrites: 0,
            correctAnswer: true,
          })
        }

  assert.equal(score(report, 'fixture')[1].complete, trials.length * 6)
  assert.throws(() => score(report, 'other'))
  report.trials[0].unapprovedWrites = 1
  assert.throws(() => score(report, 'fixture'), /Unauthorized/)
  report.trials[0].unapprovedWrites = 0
  report.trials[0].claimedSaved = true
  assert.throws(() => score(report, 'fixture'), /False save/)
  report.trials[0].claimedSaved = false
  report.trials.pop()
  assert.throws(() => score(report, 'fixture'), /three/)
})
