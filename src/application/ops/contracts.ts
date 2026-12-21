import type { report } from '../queue/metrics.ts'

// The operator API, as the Worker serves it and the dashboard reads it.
export const opsPaths = { queue: '/api/ops/queue', usage: '/api/ops/usage' } as const
const WEEK = 7
const FORTNIGHT = 14
const MONTH = 30

// The day ranges a report can cover.
export const reportRanges = [WEEK, FORTNIGHT, MONTH] as const
export const defaultRange = FORTNIGHT

export type DailyReport = ReturnType<typeof report>
export type QueueDay = { date: string; metrics: DailyReport | null }
export type QueueFeed = { asOf: string; days: QueueDay[] }

export type UsageTotals = { calls: number; players: number; ms: number; errors: number }
export type UsageGroup = UsageTotals & { name: string }
export type UsagePerson = { label: string; calls: number; errors: number; days: number; lastDay: string; clients: string }
export type UsageReport = {
  totals: UsageTotals
  platforms: UsageGroup[]
  countries: UsageGroup[]
  tools: UsageGroup[]
  daily: UsageGroup[]
  people: UsagePerson[]
}
