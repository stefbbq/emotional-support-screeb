import { type QueueMetrics, emptyMetrics, mergeMetrics, report } from '../../application/queue/metrics.ts'
import { DAY_MS, MINUTE_MS, SECOND_MS, utcDay } from '../../shared/time.ts'

const ALARM_DELAY_MS = 30_000
const REPORT_RETENTION_DAYS = 30

export const rollupName = 'ops:queue:v1'
export const reportPrefix = 'queue:v1:'
const day = DAY_MS

type Daily = { counts: QueueMetrics; expires: number; dirty: boolean }

// All calls use a single internal object and its serializer. Only the daily
// histogram crosses into operator-readable KV. Only the dashboard operator may read reports.
export const record = async (storage: DurableObjectStorage, delta: QueueMetrics, now: number) => {
  const key = reportPrefix + utcDay(now)

  await storage.transaction(async (tx) => {
    const prior = await tx.get<Daily>(key)
    const counts = mergeMetrics(prior?.counts ?? emptyMetrics(), delta)
    const expires = (Math.floor(now / day) + REPORT_RETENTION_DAYS) * day

    await tx.put(key, { counts, expires, dirty: true })
    const alarm = await tx.getAlarm()

    if (alarm === null || alarm > now + ALARM_DELAY_MS) await tx.setAlarm(now + ALARM_DELAY_MS)
  })
}

export const publish = async (storage: DurableObjectStorage, kv: KVNamespace, now: number) => {
  let next = Infinity

  for (const [key, row] of await storage.list<Daily>({ prefix: reportPrefix })) {
    if (row.expires <= now) {
      await storage.delete(key)
      continue
    }

    next = Math.min(next, row.expires)

    if (row.dirty && row.expires - now > MINUTE_MS) {
      try {
        await kv.put(key, JSON.stringify(report(row.counts)), { expiration: row.expires / SECOND_MS })
        await storage.put(key, { ...row, dirty: false })
      } catch {
        next = Math.min(next, now + MINUTE_MS)
      }
    }
  }

  if (Number.isFinite(next)) await storage.setAlarm(next)
}
