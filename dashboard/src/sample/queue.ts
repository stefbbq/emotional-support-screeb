import { DAY_MS, utcDay } from '../../../src/shared/time.ts'
import { emptyMetrics, report } from '../../../src/application/queue/metrics.ts'
import type { Feed } from '../model.ts'

// A separate local preview for empty or signed-out dashboards. Never merged with the live response.
export const example = (now: Date): Feed => {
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

    return { date: utcDay(+now - (29 - i) * DAY_MS), metrics: report(row) }
  })

  return { asOf: now.toISOString(), days }
}
