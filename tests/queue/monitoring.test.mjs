import test from 'node:test'
import assert from 'node:assert/strict'

import { attemptMetrics, counters, mergeMetrics, report } from '../../src/application/queue/metrics.ts'
import { publish, record } from '../../src/infrastructure/storage/metrics.ts'

const confirmed = {
  status: 'confirmed',
  started: 0,
  submittedAt: 28000,
  ended: 32000,
  timing: {
    backoff: { calls: 3 },
    profile: { staleReads: 2 },
    execution: { staleReads: 2 },
  },
}

const blocked = {
  id: 'private',
  characterId: 'private',
  status: 'blocked',
  index: 1,
  reason: 'No room for private',
  entries: [confirmed, { status: 'blocked', timing: {}, proposedMoves: [{ name: 'private' }] }],
}

test('a resume adds only new saves, stale reads and waits, with no identifiers or free text', () => {
  const initial = attemptMetrics(blocked)

  assert.equal(initial.runs.blocked, 1)
  assert.equal(initial.interruptions.capacity, 1)
  assert.equal(initial.stale, 2)
  const resumed = attemptMetrics({ ...blocked, metricBaseline: counters(blocked), status: 'completed', entries: [confirmed, confirmed] })
  const row = report(mergeMetrics(initial, { ...resumed, private: 'private', runs: { ...resumed.runs, private: 3 } }))

  assert.equal(row.attempts, 2)
  assert.equal(row.completionRate, 0.5)
  assert.equal(row.confirmed, 2)
  assert.equal(row.retries, 6)
  assert.equal(row.slotSeconds[row.upperBoundsSeconds.indexOf(60)], 2)
  assert.equal(row.saveConfirmationSeconds[row.upperBoundsSeconds.indexOf(5)], 2)
  assert.doesNotMatch(JSON.stringify(row), /private/)
  for (const status of ['paused', 'cancelled']) assert.equal(attemptMetrics({ ...blocked, status }).runs[status], 1)
})

test('daily reports coalesce writes, retry unavailable KV and expire in 30 days', async () => {
  const now = Date.UTC(2026, 11, 1)
  let alarm = null

  const rows = new Map(),
    writes = []

  const storage = {
    transaction: (f) => f(storage),
    get: (key) => rows.get(key),
    put: (key, row) => rows.set(key, row),
    list: () => rows,
    delete: (key) => rows.delete(key),
    getAlarm: () => alarm,
    setAlarm: (v) => (alarm = v),
  }

  const kv = { put: async (...args) => writes.push(args) }

  await record(storage, attemptMetrics(blocked), now)
  await record(storage, attemptMetrics(blocked), now + 2000)
  assert.equal(alarm, now + 30000)
  await publish(
    storage,
    {
      put: async () => {
        throw Error('offline')
      },
    },
    alarm,
  )
  assert.equal(alarm, now + 90000)
  await publish(storage, kv, alarm)
  assert.equal(alarm, Date.UTC(2026, 11, 31))
  assert.equal(writes[0][0], 'queue:v1:2026-12-01')
  assert.equal(JSON.parse(writes[0][1]).attempts, 2)
  assert.equal(writes[0][2].expiration, alarm / 1000)
  await publish(storage, kv, alarm - 20000)
  await publish(storage, kv, alarm)
  assert.equal(writes.length, 1)
  assert.equal(rows.size, 0)
})

test('operation time counts only new work across resumes and supports legacy rows', () => {
  const previous = counters(blocked)
  const run = structuredClone(blocked)

  run.metricBaseline = previous
  run.entries[1].timing = {
    InsertSocketPlugFree: { calls: 8, ms: 24000, errors: 1 },
    backoff: { calls: 1, ms: 2000 },
    secret: { calls: 1 },
  }
  const old = attemptMetrics(blocked)

  delete old.timing
  const row = mergeMetrics(old, attemptMetrics(run))

  assert.deepEqual(row.timing.InsertSocketPlugFree, { calls: 8, ms: 24000, errors: 1 })
  assert.equal(row.timing.backoff.calls, 1)
  assert.equal(row.timing.secret, undefined)
})
