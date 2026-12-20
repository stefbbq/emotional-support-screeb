import { Component } from '../../domain/components.ts'
import { Refusal } from '../../shared/refusal.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { describeStyle, freshness, savedEvidence } from '../execution/loadouts.ts'
import { currentArtifact, resolveArtifacts, skipArtifact } from '../planning/snapshot.ts'
import { completeGear } from '../planning/replacements.ts'
import { validateDestinations } from '../../domain/builds/validation.ts'
import { progressMessage, vaultQuestion } from './progress.ts'
import { waiting } from './transitions.ts'
import { measure, requiredDefinitions, simulation, timedClient } from './simulation.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership, PendingProfile, ProfileReadError } from '../../domain/game.ts'
import { applyBuild } from '../execution/crafting.ts'
import { isWaiting } from '../execution/step.ts'
import {
  type GearProfile,
  artifactBucket,
  gearSlots,
  inventoryComponents,
  listOwned,
  occupied,
  requireLoadout,
} from '../../domain/inventory/inventory.ts'
import { Journal, type Operation, type OperationStorage, type Selection } from '../execution/operations.ts'
import { armorMod } from '../planning/armor.ts'
import { type VaultMove } from '../planning/vault.ts'

const RETRY_AFTER_MS = 2_000
const BATCH_TTL_MS = 900_000
const DETAIL_CHECK_DELAY_MS = 2_000

export class PreviewBlocked extends Error {
  constructor(readonly details: object) {
    super('Resolve the listed preview issues before starting a collection.')
  }
}
export type BatchInput = Omit<Selection, 'characterId'> & { label?: string }
export type Action = 'start' | 'pause' | 'resume' | 'cancel' | 'skip' | 'revise'
export type BatchTools = {
  preview(member: Membership, characterId: string, builds: BatchInput[], keep?: string[], nextBuilds?: BatchInput[]): Promise<unknown>
  status(id?: string, waitSeconds?: number): Promise<ReturnType<typeof summary>>
  control(
    id: string,
    action: Action,
    expectedRun?: string,
    approveVaultMoves?: boolean,
    replacement?: BatchInput,
  ): Promise<ReturnType<typeof summary>>
  task(
    id: string,
    cancel: boolean,
    choice?: string,
  ): Promise<
    | (ReturnType<typeof receipt> & {
        awaitingChoice?: boolean
        requestedAction?: string
      })
    | undefined
  >
  checkIdle(target?: { membershipId: string; characterId: string; slot: number }): Promise<void>
}
export type Timings = Record<string, { calls: number; ms: number; errors: number; staleReads?: number }>
export type BatchEntry = {
  id: string
  label: string
  slot: number
  stage: string
  status: string
  vaultMoves?: VaultMove[]
  automaticMoves?: VaultMove[]
  vaulted?: string[]
  socketCount: number
  changed: number
  attempts: number
  waits: number
  lastProfile?: { components: string; mintedAt?: string; readAt: number }
  profileFailure?: { components: string; message: string; consecutive: number }
  freshness?: PendingProfile['details']
  writes?: Operation['writes']
  sourceChanges?: import('../execution/swaps.ts').SourceChange[]
  substitutions?: import('../planning/replacements.ts').Swap[]
  proposedMoves?: VaultMove[]
  vaultReview?: boolean
  recovery?: string
  priorSocketRead?: boolean
  pendingSockets?: number
  leastPending?: number
  progressAt?: number
  progressKey?: string
  check?: {
    observed?: Operation['latestGear']
    freshReads?: number
    equips?: Operation['equips']
    snapshotSent: boolean
    expectedIds: string[]
    kind: 'rejected' | 'readback' | 'throttle' | 'continuing' | 'blocked' | 'confirmed'
  }
  shaderSwaps?: Operation['shaderSwaps']
  detailChecks?: number
  nextDetailCheck?: number
  detailError?: string
  submittedAt?: number
  confirmedMint?: string
  verifiedPlugs?: number
  unreportedPlugs?: number
  timing: Timings
  started?: number
  ended?: number
  reason?: string
}
export type Batch = {
  id: string
  since: number
  member: Membership
  characterId: string
  status: 'preview' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled'
  entries: BatchEntry[]
  index: number
  created: number
  expires: number
  version?: 2
  conflictSlot?: number
  secondBatchAt?: number
  metricBaseline?: { confirmed: number; retries: number; stale: number; timing?: Timings }
  keep?: string[]
  previousConfirmed?: number[]
  skipped?: number[]
  vaultApproved?: boolean
  makeRoom?: boolean
  next: number
  reason?: string
  started?: number
  finished?: number
  previewTiming: Timings
  run?: { id: string; created: number; updated: number }
}

export async function previewBatch(
  base: BungieClient,
  member: Membership,
  characterId: string,
  builds: BatchInput[],
  since: number,
  store: OperationStorage,
  keep: string[] = [],
  runtime = { now: Date.now, id: () => crypto.randomUUID() },
  nextBuilds: BatchInput[] = [],
) {
  const explicit = validateDestinations(builds)
  const boundary = builds.length
  if (nextBuilds.length) {
    explicit.push(...validateDestinations(nextBuilds))
    if (new Set(explicit).size !== explicit.length) throw new Error('Choose a different slot for each build.')
    builds = [...builds, ...nextBuilds]
  }
  const now = runtime.now()
  const batch: Batch = {
    version: 2,
    secondBatchAt: nextBuilds.length ? boundary : undefined,
    keep: [...keep],
    id: runtime.id(),
    member,
    characterId,
    since,
    status: 'preview',
    entries: [],
    index: 0,
    created: now,
    expires: now + BATCH_TTL_MS,
    next: 0,
    previewTiming: {},
  }
  const profile = await measure(batch.previewTiming, 'profile', () =>
    base.profile<GearProfile>(
      member,
      [
        ...inventoryComponents,
        Component.CharacterLoadouts,
        Component.ItemSockets,
        ...(builds.some((b) => b.sockets.some((s) => armorMod(s.plugHash)))
          ? [Component.ProfileCurrencies, Component.ItemInstances, Component.ItemStats]
          : []),
      ],
      'approval',
    ),
  )
  builds = await resolveArtifacts(base, member, profile, characterId, builds)
  const slots = profile.characterLoadouts?.data?.[characterId]?.loadouts
  if (!slots) throw new Error('Loadout slots unavailable.')
  const recent = (await store.recentPlans?.()) ?? []
  const taken = new Set(
    recent
      .filter(
        (op) => op.membershipId === member.membershipId && op.selection.characterId === characterId && op.expiresAt > now && op.writes.save,
      )
      .map((op) => op.selection.slot),
  )
  const prepared: Operation[] = []
  const previews = []
  const owned = listOwned(profile)
  const initial = (profile.characterEquipment?.data?.[characterId]?.items ?? []).flatMap((i) =>
    i.itemInstanceId && gearSlots[i.bucketHash] ? [{ id: i.itemInstanceId, bucket: i.bucketHash }] : [],
  )
  const measured = timedClient(base, batch.previewTiming)
  const required = [...initial.map((i) => i.id), ...builds.flatMap((b) => b.itemIds)]
  const hashes = (ids: string[]) => ids.flatMap((id) => (owned.has(id) ? [owned.get(id)!.itemHash] : []))
  const socketItems = builds.flatMap((b) => b.sockets.map((s) => s.itemId))
  const defs = await requiredDefinitions(measured, hashes(required), new Set(hashes(socketItems)))
  const client = simulation(measured, structuredClone(profile), defs)
  // Vault inventory rows use the storage bucket, so resolve real slots
  // before deciding whether a later build will need a displaced item.
  const requestedBuckets = await Promise.all(
    builds.map(async (input, i) =>
      Promise.all(
        input.itemIds.map(async (id) => {
          const item = owned.get(id)
          if (!item) throw new Error(`Missing item in build ${i + 1}`)
          const def = defs.get(item.itemHash)
          const bucket = def?.inventory?.bucketTypeHash ?? (item.location !== 'vault' ? item.bucketHash : undefined)
          if (!def || !bucket || !gearSlots[bucket])
            throw new Error(`Build ${i + 1} requested ${id} from ${item.location}. This item has no equippable build slot.`)
          return bucket
        }),
      ),
    ),
  )
  const displaced = new Set<string>()
  const protectedIds = new Set(keep)
  // Restore starting plugs when a later build omits the socket.
  const history = new Map<string, Set<number>>()
  const originals = new Map<string, Map<number, number>>()
  for (const [i, input] of builds.entries()) {
    const slot = input.slot ?? slots.findIndex((r, n) => !occupied(r) && !taken.has(n + 1) && !explicit.includes(n + 1)) + 1
    if (!slot) throw new Error('Not enough empty slots for this collection. No changes made.')
    const row = requireLoadout(profile, characterId, slot)
    if ((!occupied(row) && taken.has(slot)) || (occupied(row) && !input.overwrite))
      throw new Refusal('SLOT_UNAVAILABLE', `Slot ${slot} is reserved or occupied. Explicit approval is required to overwrite.`)
    taken.add(slot)
    const buckets = requestedBuckets[i]
    const unchanged = skipArtifact(input)
    const current = unchanged ? currentArtifact(client.snapshot, characterId) : undefined
    const inherited = initial.filter((r) => !buckets.includes(r.bucket) && !(unchanged && r.bucket === artifactBucket)).map((r) => r.id)
    if (current) inherited.push(current)
    const gearPlan = await completeGear(
      client,
      client.snapshot,
      characterId,
      input.itemIds,
      inherited,
      new Set([...protectedIds, ...builds.slice(i + 1).flatMap((b) => b.itemIds)]),
    )
    const ids = new Set(gearPlan.itemIds)
    const origin = (id: string) =>
      input.itemIds.includes(id)
        ? 'requested'
        : client.snapshot.characterEquipment?.data?.[characterId]?.items.some((i) => i.itemInstanceId === id)
          ? 'retained'
          : 'restored'
    const sockets = input.sockets.map((s) => ({ ...s }))
    for (const s of sockets)
      if (s.fallbackShader !== undefined) {
        if (cosmetic(s.plugHash)?.kind !== 'shader' || cosmetic(s.fallbackShader)?.kind !== 'shader' || s.plugHash === s.fallbackShader)
          throw Error('An alternate shader requires two distinct shader choices.')
        if (i !== builds.length - 1) throw Error('Use an alternate shader only on the last build to protect later socket requirements.')
      }
    for (const id of ids) {
      if (id === current) continue
      for (const [socketIndex, plugHash] of originals.get(id) ?? []) {
        if (!sockets.some((s) => s.itemId === id && s.socketIndex === socketIndex)) sockets.push({ itemId: id, socketIndex, plugHash })
      }
    }
    if (sockets.length > 60) throw new Error('Build exceeds 60 socket changes including restorations.')
    const op: Operation = {
      gearPlan,
      membershipId: member.membershipId,
      selection: {
        characterId,
        activity: input.activity,
        artifact: input.artifact,
        itemIds: [...ids],
        sockets,
        appearance: input.appearance,
        slot,
        overwrite: input.overwrite,
      },
      expiresAt: batch.expires,
      writes: {},
      batchId: batch.id,
      profileMint: profile.responseMintedTimestamp,
    }
    const id = runtime.id()
    const journal = new Journal(id, op, { ...store, recentPlans: async () => recent, storePlan: async () => {} })
    const future = new Set(builds.slice(i + 1).flatMap((b) => b.itemIds))
    // Omitted slots can restore the character's starting equipment.
    for (const original of initial) if (requestedBuckets.slice(i + 1).some((b) => !b.includes(original.bucket))) future.add(original.id)
    op.protectedIds = [...protectedIds]
    op.futureIds = [...future]
    const result = await applyBuild(client, member, { ...op.selection, preview: true }, journal, true, {
      keep: protectedIds,
      future,
      displaced,
    })
    if (result.status === 'blocked' && result.problems?.some((p) => 'suggestion' in p))
      throw new PreviewBlocked({
        build: i + 1,
        slot,
        problems: result.problems,
        next: 'Resolve inventory space and preview again. No changes made.',
      })
    if (result.armor?.length && result.status === 'blocked') {
      const issues = result.armor.map((piece) => ({
        ...piece,
        affectedSlots: builds.flatMap((b, n) => (b.sockets.some((s) => s.itemId === piece.itemId) ? [b.slot ?? `build ${n + 1}`] : [])),
      }))
      throw new PreviewBlocked({
        build: i + 1,
        slot,
        armor: issues,
        problems: result.problems,
        next: 'Resolve this piece once across the affected builds. Preview again after any revision or in-game upgrade.',
      })
    }
    if (result.status === 'blocked')
      throw new PreviewBlocked({
        build: i + 1,
        slot,
        ...result,
        next: 'Review prerequisites, unlocks and compatible alternatives before previewing again.',
      })
    if (result.status !== 'preview') throw new Error(`Build ${i + 1} could not be previewed. ${JSON.stringify(result).slice(0, 900)}`)
    const changes = result.sockets.filter((s) => !s.alreadyInstalled)
    for (const s of changes) {
      const key = `socket:${s.itemId}:${s.socketIndex}`
      const map = originals.get(s.itemId) ?? new Map<number, number>()
      if (!map.has(s.socketIndex) && s.previousPlug) map.set(s.socketIndex, s.previousPlug)
      originals.set(s.itemId, map)
      if (s.previousPlug) {
        const old = history.get(key) ?? new Set<number>()
        old.add(s.previousPlug)
        history.set(key, old)
      }
    }
    // Execution reaches this operation only after all its predecessors were verified.
    // History explains an old read, and never grants permission to write.
    for (const [key, expected] of Object.entries(op.previousPlugs ?? {})) {
      const prior = [...(history.get(key) ?? [])].filter((hash) => hash !== expected)
      if (prior.length) (op.socketHistory ??= {})[key] = prior
    }
    const label = input.label ?? describeStyle(op.presets!).name
    for (const row of result.gear) if (row.replaces) displaced.add(row.replaces)
    batch.entries.push({
      id,
      label,
      slot,
      vaultMoves: op.vaultMoves,
      sourceChanges: result.sourceChanges,
      substitutions: gearPlan.substitutions,
      stage: 'preview',
      status: 'waiting',
      changed: 0,
      socketCount: changes.length,
      attempts: 0,
      waits: 0,
      timing: {},
    })
    previews.push({
      label,
      slot,
      flexibleShaders: sockets
        .filter((s) => s.fallbackShader)
        .map((s) => ({ ...s, primary: cosmetic(s.plugHash)?.name, alternative: cosmetic(s.fallbackShader!)?.name })),
      vaultMoves: op.vaultMoves,
      overwrite: occupied(row),
      armor: result.armor,
      before: result.before,
      appearance: describeStyle(op.presets!),
      sourceChanges: result.sourceChanges,
      substitutions: gearPlan.substitutions,
      releaseFirst: result.releaseFirst,
      gear: result.gear.map((p) => ({ ...p, origin: origin(p.itemId) })),
      changes: changes.map(({ itemId, socketIndex, plugHash, mod }) => ({
        itemId,
        socketIndex,
        plugHash,
        mod,
        origin: input.sockets.some((s) => s.itemId === itemId && s.socketIndex === socketIndex) ? 'requested' : 'restored',
      })),
    })
    prepared.push(op)
    await client.advance(member, op)
  }
  for (const [i, op] of prepared.entries()) await store.storePlan(batch.entries[i].id, op)
  return { batch, previews }
}

// Retain only the outcome for a task after another preview replaces the queue.
// A paused attempt and a later resume have distinct immutable task IDs.
export function receipt(b: Batch) {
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
      acceptedSockets: current.changed,
      plannedSockets: current.socketCount,
      freshness: current.freshness,
      recovery: current.recovery,
      lastProfile: current.lastProfile,
      profileFailure: current.profileFailure,
    },
    nextCheck: b.status === 'running' ? b.next : undefined,
    run: b.run,
    expiresAt: (b.started ?? b.created) + 3600000,
    verification: saved.map((e) => ({
      slot: e.slot,
      verifiedPlugs: e.verifiedPlugs,
      unreportedPlugs: e.unreportedPlugs,
      checks: e.detailChecks,
      reason: e.detailError,
    })),
  }
}

export function summary(b: Batch) {
  const elapsed = b.entries
    .flatMap((e) => (e.started !== undefined && e.ended !== undefined ? [e.ended - e.started] : []))
    .sort((a, b) => a - b)
  const durationMs = elapsed.length
    ? { samples: elapsed.length, median: elapsed[Math.ceil(elapsed.length / 2) - 1], p95: elapsed[Math.ceil(elapsed.length * 0.95) - 1] }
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
      monitoring: { batchId: b.id, waitSeconds: 18 },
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

export function stopBatch(batch: Batch, status: 'blocked' | 'paused' | 'cancelled' | 'completed', reason?: string) {
  batch.status = status
  batch.reason = reason
  batch.finished = Date.now()
  batch.expires = Math.min(batch.expires, Date.now() + BATCH_TTL_MS)
}

// One fresh loadout read covers all due slots. Never compare earlier slots
// with what happens to be equipped for the current build.
async function recheckSlots(b: Batch, client: BungieClient, store: OperationStorage) {
  const pending = b.entries.filter((e) => e.status === 'confirmed' && e.unreportedPlugs && (e.detailChecks ?? 0) < 3)
  const due = pending.filter((e) => (e.nextDetailCheck ?? 0) <= Date.now())
  if (due.length) {
    let profile: GearProfile | undefined
    let retry = 0
    try {
      profile = await client.profile<GearProfile>(b.member, [Component.Characters, Component.CharacterLoadouts])
    } catch (error) {
      if (error instanceof BungieThrottle) retry = error.retryAfterMs
      for (const e of due) e.detailError = 'Saved details unavailable.'
    }
    for (const e of due) {
      e.detailChecks = (e.detailChecks ?? 0) + 1
      e.nextDetailCheck = Date.now() + Math.max(retry, 2000 * 2 ** e.detailChecks)
      if (!profile) continue
      const op = await store.getPlan(e.id)
      if (!op || op.batchId !== b.id || op.selection.slot !== e.slot || !op.completed) continue
      const observed = freshness(profile, op)
      if (
        observed.freshness === 'stale' ||
        (e.confirmedMint && !(Date.parse(observed.profileMintedAt ?? '') >= Date.parse(e.confirmedMint)))
      )
        continue
      if (!profile.characterLoadouts?.data?.[b.characterId]?.loadouts[e.slot - 1]) continue
      const result = savedEvidence(op, profile)
      if (result.conflict && observed.freshness === 'newer') {
        b.conflictSlot = e.slot
        e.detailError = result.conflict
        stopBatch(b, 'paused', result.conflict)
        return true
      }
      if (!result.readback) continue
      e.verifiedPlugs = result.readback.confirmedPlugs
      e.unreportedPlugs = result.readback.unreportedPlugs
      e.confirmedMint = observed.profileMintedAt
      delete e.detailError
      if (b.conflictSlot === e.slot && !e.unreportedPlugs) delete b.conflictSlot
    }
    if (retry) {
      b.next = Date.now() + retry
      return true
    }
  }
  if (b.conflictSlot) {
    stopBatch(b, 'paused', 'Recheck this slot before continuing.')
    return true
  }
  if (b.index < b.entries.length) return false
  const left = pending.filter((e) => e.unreportedPlugs && (e.detailChecks ?? 0) < 3)
  if (left.length) b.next = Math.min(...left.map((e) => e.nextDetailCheck ?? Date.now()))
  else stopBatch(b, 'completed')
  return true
}

// The durable runner owns scheduling and terminal notification. A completed
// mutation sequence can still have read-only checks left before its receipt.
export async function advanceQueue(b: Batch, base: BungieClient, store: OperationStorage) {
  if (b.status !== 'running' || (await recheckSlots(b, base, store))) return
  const expires = b.expires
  await stepBatch(b, base, store)
  if (b.index !== b.entries.length || (b.status as string) !== 'completed') return
  const pending = b.entries.filter((e) => e.unreportedPlugs && (e.detailChecks ?? 0) < 3)
  if (!pending.length) return
  b.status = 'running'
  b.expires = expires
  delete b.finished
  b.next = Math.min(...pending.map((e) => e.nextDetailCheck ?? Date.now()))
}

// Only a definitive refusal allows a new insert. A fallback must still pass
// the normal compatibility, source and free-insertion checks on the next tick.
export function useApprovedShader(op: Operation, failed: { itemId: string; socketIndex: number; plugHash: number; error: string }) {
  if (op.writes.save || op.writes[`socket:${failed.itemId}:${failed.socketIndex}`]) return false
  const change = op.selection.sockets.find(
    (s) => s.itemId === failed.itemId && s.socketIndex === failed.socketIndex && s.plugHash === failed.plugHash,
  )
  if (!change?.fallbackShader || cosmetic(change.plugHash)?.kind !== 'shader' || cosmetic(change.fallbackShader)?.kind !== 'shader')
    return false
  ;(op.shaderSwaps ??= []).push({ ...change, replacement: change.fallbackShader, reason: failed.error })
  change.plugHash = change.fallbackShader
  delete change.fallbackShader
  return true
}

export async function stepBatch(b: Batch, base: BungieClient, store: OperationStorage) {
  if (b.status !== 'running' || b.index >= b.entries.length) return
  const entry = b.entries[b.index]
  const op = await store.getPlan(entry.id)
  if (
    !op ||
    op.batchId !== b.id ||
    op.membershipId !== b.member.membershipId ||
    op.selection.characterId !== b.characterId ||
    op.selection.slot !== entry.slot ||
    op.expiresAt <= Date.now()
  )
    return stopBatch(b, 'blocked', 'Plan expired or changed. Preview a new collection.')
  if (
    (op.vaultMoves?.length || entry.vaultMoves?.length) &&
    (!b.vaultApproved || JSON.stringify(op.vaultMoves) !== JSON.stringify(entry.vaultMoves))
  )
    return stopBatch(b, 'blocked', 'The vault moves are unapproved or changed. Review a new preview.')
  op.makeRoom = b.makeRoom === true
  if (op.automaticMoves?.length && !op.makeRoom)
    return stopBatch(b, 'blocked', 'Automatic vault permission is missing. Review the collection.')
  // Keep one monotonic cursor for this collection, including reads made
  // between journal writes. Unrelated browsing never moves this cursor.
  const prior = b.entries[b.index - 1]
  const latest = () =>
    Math.max(
      0,
      ...[op.profileMint, op.latestGear?.mintedAt, entry.lastProfile?.mintedAt, prior?.lastProfile?.mintedAt, prior?.confirmedMint]
        .map((t) => Date.parse(t ?? ''))
        .filter(Number.isFinite),
    )
  const recordWrites = () => {
    entry.writes = { ...op.writes }
    entry.shaderSwaps = op.shaderSwaps
    entry.vaulted = op.vaulted
    entry.automaticMoves = op.automaticMoves
    entry.changed = Object.entries(op.writes).filter(([key, value]) => key.startsWith('socket:') && value === 'accepted').length
  }
  const previousMint = op.profileMint
  const verifying = op.verifyOnly
  const client = timedClient(
    base,
    entry.timing,
    (components, mintedAt, stale) => {
      const failed = entry.profileFailure?.components
      if (failed && (failed === components || components.startsWith(`${failed},`))) delete entry.profileFailure
      const stamp = Date.parse(mintedAt ?? '')
      const floor = latest()
      if (floor && (!Number.isFinite(stamp) || stamp < floor)) {
        if (stale) return
        throw new PendingProfile('Bungie returned an older copy of your gear. Waiting for an update.', {
          observed: mintedAt,
          latest: new Date(floor).toISOString(),
          lastWrite: op.lastWriteAt,
          ageMs: Number.isFinite(stamp) ? Math.max(0, Date.now() - stamp) : undefined,
        })
      }
      if (Number.isFinite(stamp)) op.profileMint = mintedAt
      entry.lastProfile = { components, mintedAt, readAt: Date.now() }
    },
    entry.freshness ? entry.waits : 0,
  )
  entry.started ??= Date.now()
  entry.attempts++
  entry.status = 'running'
  const journal = new Journal(entry.id, op, store)
  const wait = (reason: string, ms: number) => {
    const transition = waiting(entry, op, reason, ms, Date.now())
    Object.assign(entry, transition.entry)
    if (transition.paused) stopBatch(b, 'paused', entry.reason)
    else b.next = transition.next
  }
  try {
    entry.stage = op.writes.save ? 'readback' : op.verifyOnly ? 'verify' : 'preparing'
    const result = await measure(entry.timing, 'execution', () =>
      applyBuild(client, b.member, { ...op.selection, preview: false }, journal, true),
    )
    recordWrites()
    entry.freshness =
      op.writes.save && result.freshness === 'stale'
        ? { observed: result.profileMintedAt, latest: op.profileMint, lastWrite: op.submittedAt }
        : undefined
    if (result.status === 'saved') delete entry.recovery
    delete entry.vaultReview
    delete entry.proposedMoves
    if (result.proposedMoves?.length) {
      entry.proposedMoves = result.proposedMoves
      entry.vaultReview = true
    } else if (result.problems) {
      entry.proposedMoves = result.problems.flatMap((p) => ('suggestion' in p && p.suggestion ? [p.suggestion as VaultMove] : []))
    }
    entry.stage = result.stage ?? 'gear'
    entry.priorSocketRead = result.priorSocketRead === true
    entry.pendingSockets = result.pendingSockets
    const reason =
      result.reason || result.error || result.failed?.error || result.problems?.[0]?.reason || 'Check current gear before resuming.'
    entry.check = {
      observed: op.latestGear,
      freshReads: op.freshReads,
      equips: op.equips,
      snapshotSent: !!(op.submittedAt || op.writes.save),
      expectedIds: op.selection.itemIds,
      kind: op.retryAfterMs
        ? 'throttle'
        : result.status === 'saved'
          ? 'confirmed'
          : result.status === 'blocked'
            ? 'blocked'
            : op.equips?.at(-1)?.items.some((r) => r.code && r.code !== 1)
              ? 'rejected'
              : op.writes.save || isWaiting(result)
                ? 'readback'
                : 'continuing',
    }
    if (result.status === 'blocked' && result.failed?.code === 1676 && useApprovedShader(op, result.failed)) {
      entry.shaderSwaps = op.shaderSwaps
      await journal.persist()
      entry.reason = 'Bungie declined the shader. Checking the approved alternative.'
      b.next = Date.now()
      return
    }
    if (result.status === 'saved') op.completed = true
    await journal.persist()
    if (result.status === 'saved') {
      if (result.readback) {
        entry.verifiedPlugs = result.readback.confirmedPlugs
        entry.unreportedPlugs = result.readback.unreportedPlugs
        if (entry.unreportedPlugs) entry.nextDetailCheck = Date.now() + DETAIL_CHECK_DELAY_MS
      }
      entry.submittedAt = op.submittedAt
      entry.confirmedMint = result.profileMintedAt
      entry.stage = 'confirmed'
      entry.status = 'confirmed'
      entry.reason = undefined
      entry.ended = Date.now()
      b.index++
      if (b.index === b.entries.length) stopBatch(b, 'completed')
      else b.next = Date.now()
    } else if (isWaiting(result)) {
      wait(reason, result.retryAfterMs)
    } else if (result.status === 'continue') {
      entry.reason = undefined
      entry.waits = 0
      b.next = Date.now()
    } else if (op.writes.save || op.retryAfterMs) {
      const ms = Math.max(op.retryAfterMs ?? 0, RETRY_AFTER_MS)
      delete op.retryAfterMs
      await journal.persist()
      wait(reason, ms)
    } else {
      entry.status = 'blocked'
      entry.reason = reason
      stopBatch(b, 'blocked', reason)
    }
  } catch (error) {
    recordWrites()
    delete entry.priorSocketRead
    if (op.writes.save) entry.stage = 'readback'
    else if (op.verifyOnly) entry.stage = 'verify'
    entry.check = {
      observed: op.latestGear,
      equips: op.equips,
      expectedIds: op.selection.itemIds,
      snapshotSent: !!(op.submittedAt || op.writes.save),
      kind: error instanceof BungieRejection ? 'rejected' : 'readback',
    }
    if (!(error instanceof PendingProfile)) entry.freshness = undefined
    if (error instanceof ProfileReadError) {
      const consecutive = (entry.profileFailure?.components === error.components ? entry.profileFailure.consecutive : 0) + 1
      entry.profileFailure = { components: error.components, message: error.message, consecutive }
      const reason = `Profile request failed (${consecutive}/3). ${error.message}`
      if (consecutive < 3) return wait(reason, 2000 * consecutive)
      entry.status = 'blocked'
      entry.check.kind = 'blocked'
      entry.reason = reason
      return stopBatch(b, 'blocked', reason)
    }
    if (error instanceof PendingProfile) {
      if (op.profileMint !== previousMint || op.verifyOnly !== verifying) await journal.persist()
      entry.freshness = { ...error.details, latest: error.details.latest ?? op.profileMint }
      return wait(error.message, RETRY_AFTER_MS)
    }
    if (error instanceof BungieRejection && error.code === 1642) {
      entry.stage = 'transfer'
      entry.recovery = 'Inventory full (1642). Rechecking locations and capacity before retrying approved transfers.'
      if (!Object.values(op.spaceRejections ?? {}).some((count) => count >= 2)) return wait(entry.recovery, RETRY_AFTER_MS)
    }
    if (error instanceof BungieThrottle) {
      entry.check.kind = 'throttle'
      return wait(error.message, error.retryAfterMs)
    }
    entry.status = 'blocked'
    entry.reason = error instanceof Error ? error.message : 'Build interrupted. Check current gear.'
    stopBatch(b, 'blocked', entry.reason)
  }
}
