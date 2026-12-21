// One ordered deadline per retained record. Existing records are indexed once
// when their player first wakes after deployment.
import { wake } from './alarm.ts'

type Row = { expiresAt: number; writes?: { save?: string } }
const prefix = 'expiry:'
// Timestamps are zero-padded so index keys sort by deadline.
const TIMESTAMP_DIGITS = 14
const SWEEP_LIMIT = 32
const indexKey = (key: string, at: number) => `${prefix + String(at).padStart(TIMESTAMP_DIGITS, '0')}:${key}`

export const indexExpiry = async (tx: DurableObjectTransaction, key: string, row: Row, old?: Row) => {
  if (old?.expiresAt === row.expiresAt) return
  if (old) await tx.delete(indexKey(key, old.expiresAt))
  await tx.put(indexKey(key, row.expiresAt), key)
  await wake(tx, row.expiresAt)
}

export const ensureIndex = async (storage: DurableObjectStorage) => {
  if ((await storage.get('expiryVersion')) === 1) return
  await storage.transaction(async (tx) => {
    if ((await tx.get('expiryVersion')) === 1) return

    for (const prefix of ['plan:', 'receipt:', 'loot:', 'evidence:']) {
      for (const [key, row] of await tx.list<Row>({ prefix })) {
        await indexExpiry(tx, key, row)
        if (row.writes?.save) await tx.put(`reserved:${key}`, key)
      }
    }

    await tx.put('expiryVersion', 1)
  })
}

export const collectExpired = async (storage: DurableObjectStorage, now: number) => {
  await ensureIndex(storage)
  const due = await storage.list<string>({ prefix, limit: SWEEP_LIMIT })

  if (!due.size) return Infinity
  const next = (index: string) => Number(index.slice(prefix.length, prefix.length + TIMESTAMP_DIGITS))
  const first = next(due.keys().next().value!)

  if (first > now) return first
  return storage.transaction(async (tx) => {
    for (const [index, key] of due) {
      if (next(index) > now) return next(index)
      const row = await tx.get<Row>(key)

      if (row && row.expiresAt <= now) {
        await tx.delete(key)
        if (key.startsWith('plan:')) await tx.delete(`reserved:${key}`)
      }

      await tx.delete(index)
    }

    return due.size === SWEEP_LIMIT ? now : Infinity
  })
}
