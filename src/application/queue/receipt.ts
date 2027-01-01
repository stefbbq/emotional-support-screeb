// What a queue reports back: the per-build receipt and the running summary.
import { HOUR_MS } from '../../shared/time.ts'
import { progressMessage, vaultQuestion } from './progress.ts'
import { type Batch, STATUS_WAIT_SECONDS } from './batch.ts'

export const P95 = 0.95

// Retain only the outcome for a task after another preview replaces the queue.
// A paused attempt and a later resume have distinct immutable task IDs.
export const receipt = (b: Batch) => {
  const saved = b.entries.filter((e) => e.status === 'confirmed')
  const confirmedSlots = [...(b.previousConfirmed ?? []), ...saved.map((e) => e.slot)]
  const outstandingSlots = b.entries.filter((e) => e.status !== 'confirmed').map((e) => e.slot)
  const current = b.conflictSlot ? b.entries.find((e) => e.slot === b.conflictSlot) : b.entries[b.index]

  const moves =
    b.status === 'blocked' && current?.vaultReview && !current.writes?.save && !current.check?.snapshotSent && b.run
      ? current.proposedMoves
      : undefined

  const vaultApproval = moves?.length
    ? { batchId: b.id, action: 'resume' as const, revision: b.run!.id, approveVaultMoves: true }
    : undefined

  const unverifiedSlots = saved.filter((e) => e.unreportedPlugs).map((e) => e.slot)

  const message =
    b.conflictSlot && b.status !== 'cancelled'
      ? `Slot ${b.conflictSlot} no longer matches its approved details. ${b.reason ?? ''}`
      : progressMessage(b, confirmedSlots, current, moves) +
        (unverifiedSlots.length ? ` Saved details still unverified in slots ${unverifiedSlots.join(', ')}.` : '')

  const decision =
    current && (b.status === 'paused' || b.status === 'blocked')
      ? {
          guidance: vaultApproval
            ? 'Unless the player explicitly authorizes this specific move, repeat message and question together and do nothing. “Keep going” alone is insufficient. On explicit approval use the queue control tool with only the fields inside vaultApproval.'
            : current.writes?.save
              ? 'On a request to continue, resume this revision to verify the pending save. Do not submit another save.'
              : undefined,
          vaultApproval,
          revision: b.run?.id,
          slot: current.slot,
          cause: b.reason,
          expiresAt: b.expires,
          snapshotSent: !!(current.writes?.save || current.check?.snapshotSent),
          saveState: current.writes?.save ?? (current.check?.snapshotSent ? 'rejected' : 'not_sent'),
          writes: current.writes,
          equips: current.check?.equips,
          vaulted: current.vaulted,
          pendingSockets: current.pendingSockets,
          remainingSlots: outstandingSlots,
          proposedMoves: current.proposedMoves,
          freshness: current.freshness,
          choices: current.writes?.save ? ['resume', 'cancel'] : ['resume', 'skip', 'revise', 'cancel'],
          question:
            vaultApproval && moves
              ? vaultQuestion(moves)
              : current.writes?.save
                ? 'Should I check the save again or leave it paused for now?'
                : 'Should I try again or leave it paused for now?',
        }
      : undefined

  return {
    batchId: b.id,
    characterId: b.characterId,
    batches: b.secondBatchAt
      ? [b.entries.slice(0, b.secondBatchAt), b.entries.slice(b.secondBatchAt)].map((group) => group.map((e) => e.slot))
      : undefined,
    status: b.status,
    detailStatus: b.conflictSlot ? 'mismatch' : unverifiedSlots.length ? 'unverified' : confirmedSlots.length ? 'verified' : 'not_saved',
    unverifiedSlots,
    conflictSlot: b.conflictSlot,
    decision,
    skippedSlots: b.skipped,
    confirmedSlots,
    outstandingSlots,
    message,
    sourceChanges: b.entries.flatMap((e) =>
      (e.sourceChanges ?? [])
        .filter(
          (s) =>
            e.status === 'confirmed' ||
            e.check?.equips?.some(
              (a) => a.characterId === s.characterId && a.items.some((i) => i.itemId === s.replacementId && i.code === 1),
            ),
        )
        .map((s) => ({ ...s, slot: e.slot, confirmed: e.status === 'confirmed' })),
    ),
    shaderSwaps: b.entries.flatMap((e) => (e.shaderSwaps ?? []).map((s) => ({ ...s, slot: e.slot }))),
    substitutions: saved.flatMap((e) => (e.substitutions ?? []).map((s) => ({ ...s, slot: e.slot }))),
    vaulted: b.entries.flatMap((e) =>
      [...(e.vaultMoves ?? []), ...(e.automaticMoves ?? [])]
        .filter((m) => e.vaulted?.includes(m.itemId))
        .map((m) => ({ slot: e.slot, itemId: m.itemId, name: m.name })),
    ),
    pendingSlots: b.entries.filter((e) => e.attempts && e.status !== 'confirmed').map((e) => e.slot),
    untouchedSlots: b.entries.filter((e) => !e.attempts).map((e) => e.slot),
    current: current && {
      slot: current.slot,
      stage: current.stage,
      reason: current.reason,
      check: current.check,
      acceptedTransfers: Object.entries(current.writes ?? {}).filter(([k, v]) => /^(transfer|vault):/.test(k) && v === 'accepted').length,
      equipAttempts: current.check?.equips?.length ?? 0,
      acceptedSockets: current.changed,
      plannedSockets: current.socketCount,
      freshness: current.freshness,
      recovery: current.recovery,
      lastProfile: current.lastProfile,
      profileFailure: current.profileFailure,
    },
    nextCheck: b.status === 'running' ? b.next : undefined,
    run: b.run,
    expiresAt: (b.started ?? b.created) + HOUR_MS,
    verification: saved.map((e) => ({
      slot: e.slot,
      verifiedPlugs: e.verifiedPlugs,
      unreportedPlugs: e.unreportedPlugs,
      checks: e.detailChecks,
      reason: e.detailError,
    })),
  }
}

export const summary = (b: Batch) => {
  const elapsed = b.entries
    .flatMap((e) => (e.started !== undefined && e.ended !== undefined ? [e.ended - e.started] : []))
    .sort((a, b) => a - b)

  const durationMs = elapsed.length
    ? { samples: elapsed.length, median: elapsed[Math.ceil(elapsed.length / 2) - 1], p95: elapsed[Math.ceil(elapsed.length * P95) - 1] }
    : undefined

  const outcome = receipt(b)
  const vaultMoveCount = b.entries.reduce((n, e) => n + (e.vaultMoves?.length ?? 0), 0)

  return {
    durationMs,
    makeRoom: b.makeRoom,
    batches: outcome.batches,
    vaultMoveCount,
    requiresVaultApproval: !!outcome.decision?.vaultApproval || (!!vaultMoveCount && !b.vaultApproved && !b.makeRoom),
    batchId: b.id,
    characterId: b.characterId,
    status: b.status,
    confirmed: b.index,
    total: b.entries.length,
    outcome: b.started ? outcome : undefined,
    decision: outcome.decision,
    previousConfirmed: b.previousConfirmed,
    skippedSlots: b.skipped,
    ...(b.status === 'running' && {
      monitoring: { batchId: b.id, waitSeconds: STATUS_WAIT_SECONDS },
      nextStep:
        'Still running. Wait for the final queue status with the same batch ID and report the confirmed slots. No additional writes are needed.',
    }),
    reason: b.reason,
    expiresAt: b.expires,
    nextCheck: b.status === 'running' ? b.next : undefined,
    elapsedMs: b.started ? (b.finished ?? Date.now()) - b.started : undefined,
    previewTiming: b.previewTiming,
    builds: b.entries.map(({ id, ...entry }) => ({ ...entry, operationId: id })),
  }
}
