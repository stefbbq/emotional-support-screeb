import type { Operation } from '../execution/operations.ts'
import type { BatchEntry } from './batch.ts'

const LONG_READ_BUDGET_MS = 330_000
const SHORT_READ_BUDGET_MS = 90_000
const IDLE_THRESHOLD_MS = 90_000
const MAX_WAIT_HISTORY = 64
const MAX_WAIT_REASON = 160
const MAX_WAIT_MS = 8_000
const BASE_WAIT_MS = 2_000
const IDLE_WAIT_MS = 12_000
const MAX_TRANSITION_WAITS = 60
// The wait doubles after every third check without progress.
const CHECKS_PER_DOUBLING = 3

// Extend observation for an older timestamp or a recognized prior socket.
// A missing acknowledgement or a genuine conflict keeps the usual
// no-progress budget. The next tick still runs all normal guards.
export const staleReadBudget = (entry: BatchEntry, op: Operation) => {
  const observed = Date.parse(entry.freshness?.observed ?? '')
  const prior = Date.parse(entry.freshness?.latest ?? '')
  const write = entry.freshness?.lastWrite ?? op.submittedAt ?? op.lastWriteAt ?? 0
  const stale = Number.isFinite(observed) && (observed < prior || observed < write)

  if (op.socketHistory && entry.priorSocketRead) return LONG_READ_BUDGET_MS
  if (!stale) return SHORT_READ_BUDGET_MS
  // Once a snapshot was sent, only readback may run, even on lost replies.
  if (op.writes.save) return LONG_READ_BUDGET_MS
  if (Object.values(op.writes).includes('sent') || op.equips?.some((a) => a.items.some((i) => i.code !== 1))) return SHORT_READ_BUDGET_MS
  return LONG_READ_BUDGET_MS
}

// Transitions are deterministic for a given observation and clock reading.
export const waiting = (entry: BatchEntry, op: Operation, reason: string, ms: number, now: number) => {
  entry = { ...entry, reason, timing: structuredClone(entry.timing) }
  const key = JSON.stringify([entry.changed, op.equips?.length, Object.keys(op.writes).length, !!op.verifyOnly])
  const remaining = entry.pendingSockets

  if (entry.progressKey !== key || (remaining !== undefined && remaining < (entry.leastPending ?? Infinity))) {
    entry.leastPending = remaining
    entry.progressKey = key
    entry.progressAt = now
    entry.waits = 0
  }

  entry.waits++
  const firstGearRead = entry.waits === 1 && entry.freshness && (entry.stage === 'transfer' || entry.stage === 'equipment')
  const backoff = Math.min(MAX_WAIT_MS, BASE_WAIT_MS * 2 ** Math.floor((entry.waits - 1) / CHECKS_PER_DOUBLING))

  ms = Math.max(ms, firstGearRead ? BASE_WAIT_MS / 2 : backoff)
  const idle = now - entry.progressAt!
  const budget = staleReadBudget(entry, op)

  if (idle >= IDLE_THRESHOLD_MS && idle < budget) ms = Math.max(ms, IDLE_WAIT_MS)

  if (idle >= budget || entry.waits > MAX_TRANSITION_WAITS) {
    entry.status = 'paused'
    entry.reason = `${reason} No further progress. Check current gear and slot before resuming this collection.`
    return { entry, paused: true as const }
  }

  const delay = (entry.timing.backoff ??= { calls: 0, ms: 0, errors: 0 })

  entry.waitLog = [
    ...(entry.waitLog ?? []).slice(1 - MAX_WAIT_HISTORY),
    {
      stage: entry.stage,
      reason: reason.slice(0, MAX_WAIT_REASON),
      started: now,
      scheduledMs: ms,
      freshness: entry.freshness,
      components: entry.lastProfile?.components,
    },
  ]
  delay.calls++
  delay.ms += ms
  entry.status = 'waiting'
  return { entry, paused: false as const, next: now + ms }
}

export const phase = (key: string) => {
  if (key.startsWith('transfer:') || key.startsWith('vault:')) return 'transfer'
  if (key.startsWith('equip:')) return 'equipment'
  if (key.startsWith('socket:')) return 'sockets'
  return key === 'save' ? 'save' : 'preparing'
}
