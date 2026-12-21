import { SECOND_MS } from '../../shared/time.ts'
import tuning from '../tuning.json' with { type: 'json' }
import type { Batch, BatchEntry } from './batch.ts'

const stages = [
  'execution',
  'backoff',
  'profile',
  'readback',
  'item',
  'TransferItem',
  'EquipItems',
  'InsertSocketPlugFree',
  'SnapshotLoadout',
] as const

const fields = ['calls', 'ms', 'errors'] as const

// Upper bound of each histogram bucket, in seconds.
const bounds = tuning.histogramSeconds

const operations = () => {
  return Object.fromEntries(stages.map((k) => [k, { calls: 0, ms: 0, errors: 0 }])) as Record<
    (typeof stages)[number],
    { calls: number; ms: number; errors: number }
  >
}

// One attempt per start/resume. Capture a baseline because entries survive resumes.
export const counters = (b: Batch) => {
  const timing = operations()

  for (const e of b.entries) for (const k of stages) for (const field of fields) timing[k][field] += e.timing[k]?.[field] ?? 0
  return {
    timing,
    ...b.entries.reduce(
      (total, e) => ({
        confirmed: total.confirmed + Number(e.status === 'confirmed'),
        retries: total.retries + (e.timing.backoff?.calls ?? 0),
        stale: total.stale + ['profile', 'readback', 'item'].reduce((n, key) => n + (e.timing[key]?.staleReads ?? 0), 0),
      }),
      { confirmed: 0, retries: 0, stale: 0 },
    ),
  }
}

const category = (e: BatchEntry | undefined, reason = '') => {
  if (e?.proposedMoves?.length || /1642|no room|inventory is full|capacity/i.test(reason)) return 'capacity'
  if (e?.profileFailure) return 'profile'
  if (e?.freshness || /stale|older copy|conflicting|converged/i.test(reason)) return 'freshness'
  if (/auth|permission|connection|expired/i.test(reason)) return 'authorization'
  if (e?.check?.kind === 'throttle' || /throttl/i.test(reason)) return 'throttle'
  if (/socket|mod|plug|energy/i.test(reason)) return 'sockets'
  if (/equip|gear/i.test(reason)) return 'equipment'
  if (/by player/i.test(reason)) return 'player'
  return 'other'
}

const bucket = (ms: number) => bounds.findIndex((n) => ms <= n * SECOND_MS)

export const emptyMetrics = () => {
  return {
    timing: operations(),
    runs: { completed: 0, paused: 0, cancelled: 0, blocked: 0 },
    interruptions: { capacity: 0, profile: 0, freshness: 0, authorization: 0, throttle: 0, sockets: 0, equipment: 0, player: 0, other: 0 },
    confirmed: 0,
    retries: 0,
    stale: 0,
    slotSeconds: bounds.map(() => 0),
    saveConfirmationSeconds: bounds.map(() => 0),
  }
}

export type QueueMetrics = ReturnType<typeof emptyMetrics>

export const attemptMetrics = (b: Batch) => {
  const row = emptyMetrics()

  if (b.status === 'running' || b.status === 'preview') return row
  row.runs[b.status]++
  if (b.status === 'blocked' || b.status === 'paused') row.interruptions[category(b.entries[b.index], b.reason)]++
  const baseline = b.metricBaseline ?? { confirmed: 0, retries: 0, stale: 0 }
  const now = counters(b)

  for (const k of stages)
    for (const field of fields) {
      row.timing[k][field] = Math.max(0, now.timing[k][field] - (b.metricBaseline?.timing?.[k]?.[field] ?? 0))
    }

  for (const key of ['confirmed', 'retries', 'stale'] as const) row[key] = Math.max(0, now[key] - baseline[key])

  for (const e of b.entries.filter((e) => e.status === 'confirmed').slice(baseline.confirmed)) {
    if (e.ended === undefined) continue

    for (const [key, at] of [
      ['slotSeconds', e.started],
      ['saveConfirmationSeconds', e.submittedAt],
    ] as const) {
      if (at === undefined || at > e.ended) continue
      const i = bucket(e.ended - at)

      row[key][i < 0 ? bounds.length - 1 : i]++
    }
  }

  return row
}

// Merge only known numeric fields, never payloads, reasons or identifiers.
export const mergeMetrics = (a: QueueMetrics, b: QueueMetrics) => {
  const out = emptyMetrics()
  const sum = (x: number, y: number) => [x, y].reduce((n, v) => n + (Number.isSafeInteger(v) && v >= 0 ? v : 0), 0)

  for (const key of ['confirmed', 'retries', 'stale'] as const) out[key] = sum(a[key], b[key])

  const merge = <T extends Record<string, number> | number[]>(result: T, left: T, right: T) => {
    for (const key of Object.keys(result)) {
      const values = result as Record<string, number>

      values[key] = sum((left as Record<string, number>)[key], (right as Record<string, number>)[key])
    }
  }

  for (const k of stages) for (const field of fields) out.timing[k][field] = sum(a.timing?.[k]?.[field], b.timing?.[k]?.[field])
  merge(out.runs, a.runs, b.runs)
  merge(out.interruptions, a.interruptions, b.interruptions)
  merge(out.slotSeconds, a.slotSeconds, b.slotSeconds)
  merge(out.saveConfirmationSeconds, a.saveConfirmationSeconds, b.saveConfirmationSeconds)
  return out
}

export const report = (row: QueueMetrics) => {
  const attempts = Object.values(row.runs).reduce((a, b) => a + b, 0)

  return { attempts, completionRate: attempts ? row.runs.completed / attempts : null, upperBoundsSeconds: bounds, ...row }
}
