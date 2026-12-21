// Start, pause, resume, cancel, skip and revise: the changes a player can make to their queue.
import { MAX_PREVIEW_BUILDS } from '../../domain/builds/validation.ts'
import { Refusal } from '../../shared/refusal.ts'
import type { Operation } from '../../application/execution/operations.ts'
import { type Batch, type BatchInput, type BatchTools, PreviewBlocked, stopBatch } from '../../application/queue/batch.ts'
import { receipt, summary } from '../../application/queue/receipt.ts'
import { previewBatch } from '../../application/queue/previewBatch.ts'
import { acceptVaultMoves, admit, approveRun, beginRun } from '../../application/queue/control.ts'
import { wake } from './alarm.ts'
import { type QueueContext, type StoredAccess, accessKey, cipher, key, signalKey } from './queueAccess.ts'
import { clearQueue, finishBatch, notifyQueue, planStore, rearmQueue } from './batchRunner.ts'

// Skipping or revising ends the stopped queue and previews the builds that remain as a new one.
const reviseQueue = async (ctx: QueueContext, b: Batch, id: string, action: 'skip' | 'revise', replacement?: BatchInput) => {
  const { runner, since, client } = ctx
  const remaining = b.entries.slice(b.index)
  const store = planStore(runner, since)

  const inputs = await Promise.all(
    remaining.map(async (e) => {
      const plan = await store.getPlan(e.id)

      if (!plan || plan.batchId !== id || plan.expiresAt <= Date.now()) throw new Refusal('STALE_REVISION', 'Preview expired.')
      if (plan.writes.save && !plan.completed) throw new Error('Verify the pending save before changing this collection.')
      const { characterId: _characterId, ...selection } = plan.selection

      return { ...selection, label: e.label }
    }),
  )

  if (action === 'skip') inputs.shift()
  else if (replacement) {
    if (replacement.slot && replacement.slot !== remaining[0].slot) throw new Error('A revision must use the same slot.')
    inputs[0] = { ...replacement, slot: remaining[0].slot, label: replacement.label ?? remaining[0].label }
  }

  const skipped = [...(b.skipped ?? []), ...(action === 'skip' ? [remaining[0].slot] : [])]

  if (!inputs.length) {
    b.skipped = skipped
    b.entries = b.entries.slice(0, b.index)
    stopBatch(b, 'completed', 'Remaining slot skipped.')
    await finishBatch(runner, b)
    return summary(b)
  }

  const revised = await previewBatch(
    client,
    b.member,
    b.characterId,
    inputs.slice(0, MAX_PREVIEW_BUILDS),
    since,
    store,
    b.keep,
    undefined,
    inputs.slice(MAX_PREVIEW_BUILDS),
  ).catch((error) => {
    if (error instanceof PreviewBlocked) return error
    throw error
  })

  if (revised instanceof PreviewBlocked)
    return {
      ...summary(b),
      revisionBlocked: revised.details,
      nextStep: 'The revised preview needs changes. The original collection remains stopped.',
    }
  const { batch, previews } = revised

  batch.makeRoom = true
  batch.previousConfirmed = receipt(b).confirmedSlots
  batch.skipped = skipped
  await runner.storage.transaction(async (tx) => {
    await clearQueue(tx)
    await tx.put(key, batch)
    await wake(tx, batch.expires)
  })
  notifyQueue(runner)
  return {
    ...summary(batch),
    preview: previews,
    nextStep: 'Review all remaining moves and overwrites with the player. Obtain fresh approval before starting this new batch.',
  }
}

export const controlQueue = async (ctx: QueueContext, ...args: Parameters<BatchTools['control']>) => {
  const { runner, since, token, get, check } = ctx
  const [id, action, expectedRun, approveVaultMoves, replacement] = args

  await check()

  if (action === 'pause' || action === 'cancel') {
    const active = await get(id)

    if (expectedRun && active.run?.id !== expectedRun) throw Error('This task has ended.')
    if (active.status === 'running') await runner.storage.put(signalKey, { id, action, run: active.run?.id })
  }

  return runner.serialize(async () => {
    await check()
    const b = await get(id)
    const draft = runner.drafts.get(id)

    if (draft) {
      if (action !== 'start' || !draft.batch || draft.since !== since || draft.expires <= Date.now())
        throw new Refusal('STALE_REVISION', 'Preview expired or invalid. Preview again.')
      const active = await runner.storage.get<Batch>(key)

      if (active && active.expires > Date.now() && ['running', 'paused', 'blocked'].includes(active.status))
        throw Error('Finish or explicitly cancel the current collection before starting another.')
    }

    admit(b, action, expectedRun, replacement)
    if (action === 'skip' || action === 'revise') return reviseQueue(ctx, b, id, action, replacement)

    if (action === 'cancel' || action === 'pause') {
      if (action === 'cancel' && b.status !== 'completed') stopBatch(b, 'cancelled', 'Stopped. Already applied changes remain.')
      if (action === 'pause' && b.status === 'running') stopBatch(b, 'paused', 'Paused by player.')
      await finishBatch(runner, b)
      return summary(b)
    }

    if (b.status === 'running' || b.status === 'completed') {
      await rearmQueue(runner, b)
      return summary(b)
    }

    const approving = approveRun(b, action, expectedRun, approveVaultMoves)
    const current = b.entries[b.index]
    const encrypted = await cipher(runner.secret, b, token, true)
    let access: string | StoredAccess = encrypted

    await runner.resolve(token, since, (grantId, expiresAt) => {
      access = { grantId, expiresAt, encrypted }
    })
    beginRun(b, crypto.randomUUID(), Date.now())
    // Preserve the no-progress budget across manual resumes.
    const store = planStore(runner, since)

    for (const e of b.entries.slice(b.index)) {
      const op = draft ? structuredClone(draft.plans.get(e.id)) : await store.getPlan(e.id)

      if (!op || op.batchId !== b.id || op.expiresAt <= Date.now())
        throw new Refusal('STALE_REVISION', 'Plan expired. Preview the collection again.')

      if (action === 'resume' && e === b.entries[b.index]) {
        op.reconcileDirect = true
        op.lastWriteAt ??= b.created
      }

      op.expiresAt = b.expires
      await store.storePlan(e.id, op)
    }

    await runner.storage.transaction(async (tx) => {
      // Pin the extra moves to both records atomically. A retry with no
      // explicit approval keeps the original plan and cannot vault more.
      if (approving) {
        const planKey = `plan:${since}:${current.id}`

        await tx.put(planKey, acceptVaultMoves(b, current, await tx.get<Operation>(planKey)))
      }

      if (current) {
        delete current.vaultReview
        delete current.proposedMoves
        delete current.reason
      }

      await tx.delete(signalKey)
      await tx.put(accessKey, access)
      await tx.put(key, b)
      await tx.setAlarm(b.next)
    })
    runner.drafts.delete(id)
    return summary(b)
  })
}
