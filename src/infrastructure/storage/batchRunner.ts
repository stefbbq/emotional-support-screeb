import { Refusal } from '../../shared/refusal.ts'
import { type BungieClient } from '../../domain/game.ts'
import type { Operation, OperationStorage } from '../../application/execution/operations.ts'
import { type Batch, type BatchTools, stopBatch } from '../../application/queue/batch.ts'
import { advanceQueue } from '../../application/queue/advanceQueue.ts'
import { receipt } from '../../application/queue/receipt.ts'
import { type QueueMetrics, attemptMetrics } from '../../application/queue/metrics.ts'
import { phase } from '../../application/queue/transitions.ts'
import { ensureIndex, indexExpiry } from './expiry.ts'
import { wake } from './alarm.ts'
import { type Signal, type StoredAccess, accessKey, cipher, key, signalKey } from './queueAccess.ts'
import { queueTools } from './queueTools.ts'

const MAX_DRAFTS = 12

export class BatchRunner {
  readonly listeners = new Set<() => void>()
  generation = 0
  // Previews are disposable. Only a successful start creates durable work.
  drafts = new Map<string, { since: number; expires: number; batch?: Batch; plans: Map<string, Operation> }>()
  remember(id: string, draft: { since: number; expires: number; batch?: Batch; plans: Map<string, Operation> }) {
    for (const [key, value] of this.drafts) if (value.expires <= Date.now()) this.drafts.delete(key)
    if (this.drafts.size >= MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!)
    this.drafts.set(id, structuredClone(draft))
  }

  discardDrafts() {
    this.drafts.clear()
  }

  previews(since: number): OperationStorage {
    return {
      recentPlans: this.plans(since).recentPlans,
      getPlan: async (id) => {
        const draft = this.drafts.get(id)

        return draft?.since === since && draft.expires > Date.now() ? structuredClone(draft.plans.get(id)) : undefined
      },
      storePlan: async (id, op) => this.remember(id, { since, expires: op.expiresAt, plans: new Map([[id, op]]) }),
    }
  }
  notify() {
    this.generation++
    for (const wake of this.listeners) wake()
  }

  changed(version: number, wait: number) {
    return new Promise<void>((resolve) => {
      if (version !== this.generation || wait <= 0) return resolve()

      const wake = () => {
        clearTimeout(timer)
        this.listeners.delete(wake)
        resolve()
      }

      const timer = setTimeout(wake, wait)

      this.listeners.add(wake)
    })
  }

  constructor(
    readonly storage: DurableObjectStorage,
    readonly secret: string,
    readonly serialize: <T>(run: () => Promise<T>) => Promise<T>,
    readonly authorized: (since: number) => Promise<boolean>,
    readonly resolve: (token: string, since: number, verified?: (grantId: string, expiresAt: number) => void) => Promise<BungieClient>,
    readonly report?: (metrics: QueueMetrics) => void,
  ) {}

  async clear(tx: DurableObjectTransaction) {
    await tx.delete([key, accessKey, signalKey])
  }

  // A running batch advances only on its alarm. Restore one lost to repeated alarm failures.
  async rearm(b: Batch) {
    if (b.status === 'running' && b.expires > Date.now()) await wake(this.storage, Math.max(b.next, Date.now()))
  }

  plans(since: number): OperationStorage {
    const planKey = (id: string) => `plan:${since}:${id}`

    return {
      recentPlans: async () => {
        await ensureIndex(this.storage)
        const refs = await this.storage.list<string>({ prefix: 'reserved:' })
        const plans = await Promise.all([...refs.values()].map((id) => this.storage.get<Operation>(id)))

        return plans.filter((p) => !!p && p.expiresAt > Date.now()) as Operation[]
      },
      getPlan: (id) => this.storage.get<Operation>(planKey(id)),
      storePlan: async (id, value) => {
        if (!(await this.authorized(since))) throw new Error('Connection revoked.')
        const name = planKey(id)

        await this.storage.transaction(async (tx) => {
          const old = await tx.get<Operation>(name)

          await indexExpiry(tx, name, value, old)
          if (value.writes.save && !old?.writes.save) await tx.put(`reserved:${name}`, name)
          if (!value.writes.save && old?.writes.save) await tx.delete(`reserved:${name}`)
          await tx.put(name, value)
        })
      },
    }
  }

  tools(since: number, client: BungieClient, token: string, canWrite: boolean): BatchTools {
    return queueTools(this, since, client, token, canWrite)
  }

  async finish(b: Batch) {
    const current = b.entries[b.index]

    if (current && b.run) {
      const op = await this.plans(b.since).getPlan(current.id)

      if (op?.batchId === b.id) {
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
    }

    const emit = await this.storage.transaction(async (tx) => {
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

    this.notify()
    if (emit) this.report?.(attemptMetrics(b))
  }

  // Called by the same serialized alarm as loot expiration. Intent records are
  // durable before each external write, so a redelivered alarm reconciles state.
  async tick(): Promise<number> {
    const b = await this.storage.get<Batch>(key)

    if (!b) return Infinity

    if (b.expires <= Date.now()) {
      await this.storage.transaction((tx) => this.clear(tx))
      return Infinity
    }

    if (b.status !== 'running') return b.expires
    if (b.next > Date.now()) return Math.min(b.expires, b.next)

    const signal = async () => {
      const s = await this.storage.get<Signal>(signalKey)

      return s?.id === b.id && (!s.run || s.run === b.run?.id) ? s.action : undefined
    }

    try {
      const access = await this.storage.get<string | StoredAccess>(accessKey)

      if (!access || !(await this.authorized(b.since))) throw new Refusal('STALE_REVISION', 'Authorization expired.')
      const token = await cipher(this.secret, b, typeof access === 'string' ? access : access.encrypted, false)
      const client = await this.resolve(token, b.since)
      const plans = this.plans(b.since)

      plans.beforeWrite = async (write) => {
        if ((await signal()) || Date.now() >= b.expires || !(await this.authorized(b.since))) throw new Error('Queue interrupted.')
        const entry = b.entries[b.index]

        if (entry.stage !== phase(write)) {
          entry.stage = phase(write)
          await this.storage.put(key, b)
          this.notify()
        }
      }

      if (!(await signal())) await advanceQueue(b, client, plans)
    } catch (error) {
      console.warn('Queue tick stopped:', error instanceof Error ? error.message : 'unknown error')
      stopBatch(b, 'paused', 'Could not validate access or resume the task. Check this connection and resume with the same batch ID.')
    }

    const action = await signal()

    if (action && (b.status as string) !== 'completed')
      stopBatch(b, action === 'pause' ? 'paused' : 'cancelled', 'Stopped by player. Already applied changes remain.')
    if (b.run) b.run.updated = Date.now()

    if (b.status !== 'running') {
      await this.finish(b)
      return b.expires
    }

    await this.storage.put(key, b)
    this.notify()
    return Math.min(b.expires, b.next)
  }
}
