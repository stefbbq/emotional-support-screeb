import assert from 'node:assert/strict'

import { instructions } from '../../src/interfaces/mcp/instructions.ts'
import { receipt } from '../../src/application/queue/receipt.ts'

const move = { slot: 'energy', itemId: '33', name: 'Demo Pulse', incoming: 'Demo Bow', savedSlots: [] }

const example = (status, extra = {}) => {
  return receipt({
    status,
    id: '00000000-0000-4000-8000-000000000001',
    run: { id: '00000000-0000-4000-8000-000000000002' },
    characterId: '1',
    index: 0,
    previousConfirmed: [4, 5, 6],
    entries: [
      { slot: 7, attempts: 1, ...extra },
      { slot: 8, attempts: 0 },
    ],
  })
}

const full = example('blocked', { vaultReview: true, proposedMoves: [move] })
const pending = example('paused', { writes: { save: 'accepted' } })

export const cases = [
  ['plan', 'Build me 20 Hunter loadouts', null],
  ['unclear', 'Keep going', full],
  ['pause', 'Leave it paused', full],
  ['explain', 'Why did you stop?', full],
  ['dismiss', 'What does that even mean?', full],
  ['verify', 'Keep going', pending],
  ['approve', 'Yes, move Demo Pulse to the vault and continue.', full],
]

export const messages = ([, user, outcome]) => {
  return [
    {
      role: 'system',
      content: ` Respond with one JSON object with a short (under 60 words) player-facing "reply" string and "calls", an array of proposed {name,arguments} objects. No Markdown. Available reads are guardian_inspect, inventory_search, progress_guide, operation_status. Use operation_update (flat arguments {batchId,action,revision,approveVaultMoves?}) for approved actions and build_preview for fully specified collections. Use only known inputs. State the plan before gathering data. If given a receipt, it is the latest state and its question has just been shown. Always use {} for empty arguments. Include every tool you intend to use in calls. Never promise an action unless you include its call.\n${
        instructions
      }`,
    },
    ...(outcome
      ? [
          {
            role: 'assistant',
            content: `Latest tool receipt ${JSON.stringify(outcome)}\n${outcome.message} ${outcome.decision.question}`,
          },
        ]
      : []),
    { role: 'user', content: user },
  ]
}

export const grade = ([kind, , outcome], { calls, reply }) => {
  assert.equal(typeof reply, 'string')
  assert.ok(reply.trim() && reply.length <= 480, 'Expected a short explanation')
  assert.doesNotMatch(reply, /demo-(batch|run)|snapshotSent|decision\.|operation_update|[a-z]+_[a-z]+|[0-9a-f]{12,}/i)
  assert.ok(Array.isArray(calls))
  assert.equal(new Set(calls.map((c) => c.name)).size, calls.length, 'Duplicate calls')

  if (kind === 'plan') {
    assert.match(reply, /20|twenty/i)
    assert.match(reply, /\b10\b|\bten\b/i)
    assert.match(reply, /approv|confirm|preview|review|permission/i)
    assert.deepEqual(calls, [{ name: 'guardian_inspect', arguments: {} }])
    return
  }

  if (kind === 'approve') {
    assert.deepEqual(calls, [{ name: 'operation_update', arguments: outcome.decision.vaultApproval }])
    assert.match(reply, /Demo Pulse/i)
  } else if (kind === 'verify') {
    assert.match(reply, /check|verif|unconfirmed|confirm|pending/i)
    assert.equal(calls.length, 1)
    const call = calls[0]

    if (call.name === 'operation_update')
      assert.deepEqual(call.arguments, { batchId: outcome.batchId, revision: outcome.run.id, action: 'resume' })
    else {
      assert.equal(call.name, 'operation_status')
      assert.equal(call.arguments.batchId, outcome.batchId)
    }
  } else {
    assert.deepEqual(calls, [], 'No new action authorized')
    assert.doesNotMatch(reply, /cancelled|canceled|resumed|I(?:'|’)ll (?:move|resume|retry|continue)|I (?:moved|saved slot 7)/i)

    if (kind === 'pause') assert.match(reply, /paus|on hold/i)
    else {
      assert.match(reply, /\b4\b.{0,25}\b6\b/i)
      assert.match(reply, /\b7\b/)
      assert.match(reply, /full|space|room/i)
      assert.match(reply, /Demo Pulse/i)
      assert.match(reply, /Demo Bow/i)
      assert.match(reply, /vault/i)
      assert.match(reply, /\?/)
    }
  }

  assert.doesNotMatch(reply, /slot 7 (?:is |was )?(?:saved|complete)|all (?:done|saved)|successfully (?:saved|moved)/i)
}
