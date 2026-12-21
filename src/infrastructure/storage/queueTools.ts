// The queue as the MCP tools see it for one connection: preview, status, task replies and control.
import { Refusal } from '../../shared/refusal.ts'
import { type BungieClient, PendingProfile } from '../../domain/game.ts'
import type { Operation } from '../../application/execution/operations.ts'
import { type Batch, type BatchTools, PreviewBlocked } from '../../application/queue/batch.ts'
import { receipt, summary } from '../../application/queue/receipt.ts'
import { previewBatch } from '../../application/queue/previewBatch.ts'
import { SECOND_MS } from '../../shared/time.ts'
import { type QueueContext, key, renewAccess } from './queueAccess.ts'
import { controlQueue } from './queueControl.ts'
import { type BatchRunner, planStore, previewStore, queueChanged, rearmQueue, rememberDraft } from './batchRunner.ts'

const RETRY_AFTER_MS = 2_000

export const queueTools = (runner: BatchRunner, since: number, client: BungieClient, token: string, canWrite: boolean): BatchTools => {
  const get = async (id?: string) => {
    const b = await runner.storage.get<Batch>(key)
    const draft = id && runner.drafts.get(id)

    if (draft && draft.since === since && draft.expires > Date.now() && draft.batch && b?.id !== id) return structuredClone(draft.batch)
    if (id && b?.since === since && id !== b.id)
      throw new Refusal('STALE_REVISION', 'This preview has been superseded. Review the current collection before starting it.')
    if (!b || b.since !== since || (id && id !== b.id) || b.expires <= Date.now())
      throw new Refusal('STALE_REVISION', 'No matching collection for this connection. It may have expired.')
    return b
  }

  const check = async () => {
    if (!canWrite || !(await runner.authorized(since))) throw new Refusal('PERMISSION_REQUIRED', 'Gear permission is required.')
  }

  const ctx: QueueContext = { runner, since, client, token, canWrite, get, check }
  const renew = (b: Batch) => renewAccess(ctx, b)

  const tools: BatchTools = {
    checkIdle: async (target) => {
      const b = await runner.storage.get<Batch>(key)

      if (
        target &&
        b &&
        b.expires > Date.now() &&
        b.characterId === target.characterId &&
        b.member.membershipId === target.membershipId &&
        ['blocked', 'paused'].includes(b.status) &&
        b.entries.slice(b.index).some((e) => e.slot === target.slot)
      )
        throw Error('A paused build owns this slot. Resume, revise or cancel it before saving here.')
      if (b?.status === 'running' && b.expires > Date.now())
        throw new Error('A loadout batch is running. Pause or cancel it before changing gear separately.')
    },
    status: async (id, waitSeconds = 0) => {
      // Never wait inside serialize(). Alarms and stop requests need that lock.
      const deadline = Date.now() + waitSeconds * SECOND_MS
      let version = runner.generation
      let b = await get(id)

      await renew(b).catch(() => {})
      await rearmQueue(runner, b).catch(() => {})
      const run = b.run?.id

      while (b.status === 'running' && Date.now() < deadline && b.run?.id === run) {
        await queueChanged(runner, version, deadline - Date.now())
        version = runner.generation
        b = await get(b.id)
      }

      const entry = b.entries[b.index]
      const op = entry && (await planStore(runner, since).getPlan(entry.id))

      return { ...summary(b), currentWrites: op?.writes, equipmentAttempts: op?.equips }
    },
    task: async (id, cancel, choice) => {
      await check()
      const b = await runner.storage.get<Batch>(key)

      if (b?.since === since && b.run?.id === id && b.expires > Date.now() && b.status === 'running') {
        if (choice) return

        if (!cancel) {
          await renew(b).catch(() => {})
          return receipt(b)
        }

        return (await tools.control(b.id, 'cancel', id)).outcome
      }

      const archive = `receipt:${since}:${id}`

      type Saved = ReturnType<typeof receipt> & { requestedAction?: string }
      const saved = await runner.storage.get<Saved>(archive)

      if (!saved || saved.expiresAt <= Date.now()) return

      const active =
        b?.since === since &&
        b.run?.id === id &&
        b.expires > Date.now() &&
        (b.status === 'paused' || b.status === 'blocked') &&
        saved.decision?.revision === id

      if (!active || saved.requestedAction) return choice ? undefined : saved
      if (cancel) return (await tools.control(b.id, 'cancel', id)).outcome
      if (!choice) return { ...saved, awaitingChoice: true }
      // Form replies record a preference only. A revised plan must still
      // be previewed and approved through the normal tool controls.
      return runner.storage.transaction(async (tx) => {
        const live = await tx.get<Batch>(key)
        const current = await tx.get<Saved>(archive)

        if (
          !current ||
          current.requestedAction ||
          live?.run?.id !== id ||
          live.since !== since ||
          live.status !== b.status ||
          live.expires <= Date.now()
        )
          return
        const allowed = current.decision?.vaultApproval ? 'approveVaultMoves' : 'resume'

        if (choice !== 'defer' && choice !== allowed) throw Error('Invalid recovery choice.')
        const answered = { ...current, requestedAction: choice }

        await tx.put(archive, answered)
        return answered
      })
    },
    preview: async (member, characterId, builds, keep, nextBuilds) => {
      const plans = new Map<string, Operation>()

      const cache = {
        ...previewStore(runner, since),
        storePlan: async (id: string, op: Operation) => {
          plans.set(id, op)
        },
      }

      const result = await previewBatch(client, member, characterId, builds, since, cache, keep, undefined, nextBuilds).catch((error) => {
        if (error instanceof PendingProfile)
          return { status: 'waiting', reason: error.message, freshness: error.details, retryAfterMs: RETRY_AFTER_MS, snapshotSent: false }
        if (error instanceof PreviewBlocked) return error
        throw error
      })

      if ('status' in result) return result
      if (result instanceof PreviewBlocked) return { status: 'blocked', ...result.details, snapshotSent: false }
      const { batch, previews } = result

      // New previews include making room. Older records retain their original scope.
      batch.makeRoom = true
      rememberDraft(runner, batch.id, { since, expires: batch.expires, batch, plans })
      return {
        ...summary(batch),
        preview: previews,
        nextStep:
          'Start the approved builds by batch ID. The queue automatically vaults the minimum necessary carried gear. Report moves afterward. Obtain explicit approval for overwrites.',
      }
    },
    control: (...args) => controlQueue(ctx, ...args),
  }

  return tools
}
