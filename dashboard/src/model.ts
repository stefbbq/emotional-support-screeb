import type { DailyReport, QueueDay, QueueFeed } from '../../src/application/ops/contracts.ts'
import { type QueueMetrics, emptyMetrics, mergeMetrics, report } from '../../src/application/queue/metrics.ts'

export type { DailyReport }
export type Day = QueueDay
export type Feed = QueueFeed

export const outcomes = ['completed', 'paused', 'blocked', 'cancelled'] as const
export const reasons: Record<keyof QueueMetrics['interruptions'], string> = {
  capacity: 'Inventory full',
  freshness: 'Stale gear data',
  profile: 'Profile unavailable',
  equipment: 'Equipment conflict',
  sockets: 'Mods & sockets',
  throttle: 'Rate limit',
  authorization: 'Authorization',
  player: 'Player request',
  other: 'Other',
}

export function aggregate(days: Day[]) {
  const rows = days.flatMap((day) => (day.metrics ? [day.metrics] : []))
  const counts = rows.reduce<QueueMetrics>((total, row) => mergeMetrics(total, row), emptyMetrics())
  return { ...report(counts), reported: rows.length }
}

export const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0)
export const count = (n: number) => n.toLocaleString('en-US')
export const percent = (rate: number | null) => (rate === null ? '—' : `${(rate * 100).toFixed(1)}%`)
export const dateLabel = (date: string) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
export const duration = (s: number) => (s < 60 ? `${s}s` : `${s / 60}m`)

export function percentile(values: number[], bounds: number[], p: number) {
  const n = sum(values)
  if (!n) return '—'
  let target = Math.ceil(n * p)
  for (const [index, value] of values.entries()) {
    target -= value
    if (target <= 0) return index === bounds.length - 1 ? `> ${duration(bounds[index - 1])}` : `≤ ${duration(bounds[index])}`
  }
  return '—'
}

// A separate local preview for empty or signed-out dashboards. Never merged with the live response.
export function example(now: Date): Feed {
  const volume = [25, 20, 12, 18, 24, 32, 39, 33, 26, 19, 15, 29, 37, 42, 31, 24, 33, 38, 25, 19, 23, 30, 41, 33, 24, 31, 39, 46, 37, 21]
  const days = volume.map((n, i) => {
    const row = emptyMetrics()
    const paused = (i * 3) % 5,
      blocked = (i % 3) + 1,
      cancelled = i % 2
    row.runs = { completed: n - paused - blocked - cancelled, paused, blocked, cancelled }
    row.interruptions.capacity = blocked
    row.interruptions.freshness = Math.ceil(paused / 2)
    row.interruptions[i % 3 === 0 ? 'profile' : 'sockets'] = Math.floor(paused / 2)
    row.confirmed = row.runs.completed * 3 + paused
    row.retries = n + (i % 5) * 6
    for (const [i, k] of (Object.keys(row.timing) as (keyof typeof row.timing)[]).entries()) {
      const calls = row.confirmed * [4, 3, 8, 2, 7, 4, 2, 16, 1][i]
      row.timing[k] = { calls, ms: calls * [11000, 4000, 850, 280, 190, 240, 760, 1750, 600][i], errors: Math.floor(calls / 130) }
    }
    row.stale = Math.round(n * 0.35) + (i % 5)
    for (let j = 0; j < row.confirmed; j++) {
      row.slotSeconds[[2, 3, 3, 4, 4, 4, 5, 5, 5, 5, 5, 5, 6, 6, 7, 8][(j + i) % 16]]++
      row.saveConfirmationSeconds[[0, 0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 4, 5, 6][(j + i) % 16]]++
    }
    return { date: new Date(+now - (29 - i) * 86400000).toISOString().slice(0, 10), metrics: report(row) }
  })
  return { asOf: now.toISOString(), days }
}
