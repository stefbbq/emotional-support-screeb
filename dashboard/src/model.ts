import type { DailyReport, QueueDay, QueueFeed } from '../../src/application/ops/contracts.ts'
import { type QueueMetrics, emptyMetrics, mergeMetrics, report } from '../../src/application/queue/metrics.ts'

export type { DailyReport }
export type Day = QueueDay
export type Feed = QueueFeed

export const PERCENT = 100
const SECONDS_PER_MINUTE = 60
// Where the hours and minutes sit in an ISO timestamp such as 2026-01-31T12:34:56Z.
const ISO_TIME_START = 11
const ISO_TIME_END = 16

export const utcTime = (iso: string) => iso.slice(ISO_TIME_START, ISO_TIME_END)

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

export const aggregate = (days: Day[]) => {
  const rows = days.flatMap((day) => (day.metrics ? [day.metrics] : []))
  const counts = rows.reduce<QueueMetrics>((total, row) => mergeMetrics(total, row), emptyMetrics())

  return { ...report(counts), reported: rows.length }
}

export const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0)
export const count = (n: number) => n.toLocaleString('en-US')
export const percent = (rate: number | null) => (rate === null ? '—' : `${(rate * PERCENT).toFixed(1)}%`)
export const dateLabel = (date: string) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
export const duration = (s: number) => (s < SECONDS_PER_MINUTE ? `${s}s` : `${s / SECONDS_PER_MINUTE}m`)

export const percentile = (values: number[], bounds: number[], p: number) => {
  const n = sum(values)

  if (!n) return '—'
  let target = Math.ceil(n * p)

  for (const [index, value] of values.entries()) {
    target -= value
    if (target <= 0) return index === bounds.length - 1 ? `> ${duration(bounds[index - 1])}` : `≤ ${duration(bounds[index])}`
  }

  return '—'
}
