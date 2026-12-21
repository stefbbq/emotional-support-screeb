import { Refusal } from '../../shared/refusal.ts'
import { type BungieClient } from '../../domain/game.ts'
import type { Operation, OperationStorage } from '../../application/execution/operations.ts'
import { type Batch, stopBatch } from '../../application/queue/batch.ts'
import { advanceQueue } from '../../application/queue/advanceQueue.ts'
import { receipt } from '../../application/queue/receipt.ts'
import { type QueueMetrics, attemptMetrics } from '../../application/queue/metrics.ts'
import { phase } from '../../application/queue/transitions.ts'
import { ensureIndex, indexExpiry } from './expiry.ts'
import { wake } from './alarm.ts'
import { type Signal, type StoredAccess, accessKey, cipher, key, signalKey } from './queueAccess.ts'

const MAX_DRAFTS = 12

export type Draft = { since: number; expires: number; batch?: Batch; plans: Map<string, Operation> }

// One player's queue: what it is given to work with, and the little it keeps in memory between requests.
export type BatchRunner = {
  readonly storage: DurableObjectStorage
  readonly secret: string
  readonly serialize: <T>(run: () => Promise<T>) => Promise<T>
  readonly authorized: (since: number) => Promise<boolean>
  readonly resolve: (token: string, since: number, verified?: (grantId: string, expiresAt: number) => void) => Promise<BungieClient>
  readonly report?: (metrics: QueueMetrics) => void
  readonly listeners: Set<() => void>
  // Previews are disposable. Only a successful start creates durable work.
  readonly drafts: Map<string, Draft>
  generation: number
}

export const createBatchRunner = (
  storage: BatchRunner['storage'],
  secret: string,
  serialize: BatchRunner['serialize'],
  authorized: BatchRunner['authorized'],
  resolve: BatchRunner['resolve'],
  report?: BatchRunner['report'],
): BatchRunner => ({ storage, secret, serialize, authorized, resolve, report, listeners: new Set(), drafts: new Map(), generation: 0 })

export const rememberDraft = ({ drafts }: BatchRunner, id: string, draft: Draft) => {
  for (const [name, value] of drafts) if (value.expires <= Date.now()) drafts.delete(name)
  if (drafts.size >= MAX_DRAFTS) drafts.delete(drafts.keys().next().value!)
  drafts.set(id, structuredClone(draft))
}

export const discardDrafts = ({ drafts }: BatchRunner) => drafts.clear()

export const notifyQueue = (runner: BatchRunner) => {
  runner.generation++
  for (const listener of runner.listeners) listener()
}

// Resolves when the queue next changes, or after `wait` milliseconds.
export const queueChanged = (runner: BatchRunner, version: number, wait: number) => {
  return new Promise<void>((resolve) => {
    if (version !== runner.generation || wait <= 0) return resolve()

    const done = () => {
      clearTimeout(timer)
      runner.listeners.delete(done)
      resolve()
    }

    const timer = setTimeout(done, wait)

    runner.listeners.add(done)
  })
}

export const clearQueue = async (tx: DurableObjectTransaction) => {
  await tx.delete([key, accessKey, signalKey])
}

// A running batch advances only on its alarm. Restore one lost to repeated alarm failures.
export const rearmQueue = async ({ storage }: BatchRunner, b: Batch) => {
  if (b.status === 'running' && b.expires > Date.now()) await wake(storage, Math.max(b.next, Date.now()))
}

export const planStore = ({ storage, authorized }: BatchRunner, since: number): OperationStorage => {
  const planKey = (id: string) => `plan:${since}:${id}`

  return {
    recentPlans: async () => {
      await ensureIndex(storage)
      const refs = await storage.list<string>({ prefix: 'reserved:' })
      const plans = await Promise.all([...refs.values()].map((id) => storage.get<Operation>(id)))

      return plans.filter((p) => !!p && p.expiresAt > Date.now()) as Operation[]
    },
    getPlan: (id) => storage.get<Operation>(planKey(id)),
    storePlan: async (id, value) => {
      if (!(await authorized(since))) throw new Error('Connection revoked.')
      const name = planKey(id)

      await storage.transaction(async (tx) => {
        const old = await tx.get<Operation>(name)

        await indexExpiry(tx, name, value, old)
        if (value.writes.save && !old?.writes.save) await tx.put(`reserved:${name}`, name)
        if (!value.writes.save && old?.writes.save) await tx.delete(`reserved:${name}`)
        await tx.put(name, value)
      })
    },
  }
}

export const previewStore = (runner: BatchRunner, since: number): OperationStorage => {
  return {
    recentPlans: planStore(runner, since).recentPlans,
    getPlan: async (id) => {
      const draft = runner.drafts.get(id)

      return draft?.since === since && draft.expires > Date.now() ? structuredClone(draft.plans.get(id)) : undefined
    },
    storePlan: async (id, op) => rememberDraft(runner, id, { since, expires: op.expiresAt, plans: new Map([[id, op]]) }),
  }
}

// Copies what the current entry's plan recorded onto the entry, so the receipt shows it.
const carryProgress = async (runner: BatchRunner, b: Batch) => {
  const current = b.entries[b.index]

  if (!current || !b.run) return

  const op = await planStore(runner, b.since).getPlan(current.id)

  if (op?.batchId !== b.id) return

  current.writes = { ...op.writes }
  current.vaulted = op.vaulted
  current.automaticMoves = op.automaticMoves
  current.check = {
    ...current.check,
    observed: current.check?.observed ?? op.latestGear,
    equips: op.equips,
    kind: current.check?.kind ?? 'continuing',
    expectedIds: op.selection.itemIds,
    snapshotSent: !!(op.writes.save || op.submittedAt),
  }
}

export const finishBatch = async (runner: BatchRunner, b: Batch) => {
  await carryProgress(runner, b)

  const emit = await runner.storage.transaction(async (tx) => {
    let first = false

    if (b.run) {
      b.run.updated = b.finished ?? Date.now()
      const outcome = receipt(b)
      const archive = `receipt:${b.since}:${b.run.id}`
      const prior = await tx.get<ReturnType<typeof receipt>>(archive)

      first = !prior && !(await tx.get('reviewExpires'))

      if (!prior || (b.status === 'cancelled' && prior.decision)) {
        await indexExpiry(tx, archive, outcome)
        await tx.put(archive, outcome)
      }
    }

    await tx.put(key, b)
    await tx.delete([accessKey, signalKey])
    await wake(tx, b.expires)
    return first
  })

  notifyQueue(runner)
  if (emit) runner.report?.(attemptMetrics(b))
}

const pendingSignal = async ({ storage }: BatchRunner, b: Batch) => {
  const s = await storage.get<Signal>(signalKey)

  return s?.id === b.id && (!s.run || s.run === b.run?.id) ? s.action : undefined
}

// Runs the batch's next step with the stored access, unless the player has asked it to stop.
const advance = async (runner: BatchRunner, b: Batch) => {
  const { storage, secret, authorized, resolve } = runner
  const access = await storage.get<string | StoredAccess>(accessKey)

  if (!access || !(await authorized(b.since))) throw new Refusal('STALE_REVISION', 'Authorization expired.')
  const token = await cipher(secret, b, typeof access === 'string' ? access : access.encrypted, false)
  const client = await resolve(token, b.since)
  const plans = planStore(runner, b.since)

  plans.beforeWrite = async (write) => {
    if ((await pendingSignal(runner, b)) || Date.now() >= b.expires || !(await authorized(b.since))) throw new Error('Queue interrupted.')
    const entry = b.entries[b.index]

    if (entry.stage !== phase(write)) {
      entry.stage = phase(write)
      await storage.put(key, b)
      notifyQueue(runner)
    }
  }

  if (!(await pendingSignal(runner, b))) await advanceQueue(b, client, plans)
}

// Called by the same serialized alarm as loot expiration. Intent records are
// durable before each external write, so a redelivered alarm reconciles state.
export const tickQueue = async (runner: BatchRunner): Promise<number> => {
  const { storage } = runner
  const b = await storage.get<Batch>(key)

  if (!b) return Infinity

  if (b.expires <= Date.now()) {
    await storage.transaction(clearQueue)
    return Infinity
  }

  if (b.status !== 'running') return b.expires
  if (b.next > Date.now()) return Math.min(b.expires, b.next)

  try {
    await advance(runner, b)
  } catch (error) {
    console.warn('Queue tick stopped:', error instanceof Error ? error.message : 'unknown error')
    stopBatch(b, 'paused', 'Could not validate access or resume the task. Check this connection and resume with the same batch ID.')
  }

  const action = await pendingSignal(runner, b)

  if (action && (b.status as string) !== 'completed')
    stopBatch(b, action === 'pause' ? 'paused' : 'cancelled', 'Stopped by player. Already applied changes remain.')
  if (b.run) b.run.updated = Date.now()

  if (b.status !== 'running') {
    await finishBatch(runner, b)
    return b.expires
  }

  await storage.put(key, b)
  notifyQueue(runner)
  return Math.min(b.expires, b.next)
}
