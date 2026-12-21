// Checks a set of builds against the live inventory and turns them into a queue the player can approve.
import { Component } from '../../domain/components.ts'
import { Refusal } from '../../shared/refusal.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { describeStyle } from '../execution/loadouts.ts'
import { currentArtifact, resolveArtifacts, skipArtifact } from '../planning/snapshot.ts'
import { completeGear } from '../planning/replacements.ts'
import { MAX_SOCKET_CHANGES, validateDestinations } from '../../domain/builds/validation.ts'
import { measure, requiredDefinitions, simulation, timedClient } from './simulation.ts'
import { type BungieClient, type Membership } from '../../domain/game.ts'
import { applyBuild } from '../execution/crafting.ts'
import {
  type GearProfile,
  artifactBucket,
  gearSlots,
  inventoryComponents,
  listOwned,
  occupied,
  requireLoadout,
} from '../../domain/inventory/inventory.ts'
import { type Operation, type OperationStorage, openJournal } from '../execution/operations.ts'
import { armorMod } from '../planning/armor.ts'
import { BATCH_TTL_MS, BATCH_VERSION, type Batch, type BatchInput, PreviewBlocked } from './batch.ts'

export const MAX_ERROR_DETAIL = 900

export const previewBatch = async (
  base: BungieClient,
  member: Membership,
  characterId: string,
  builds: BatchInput[],
  since: number,
  store: OperationStorage,
  keep: string[] = [],
  runtime = { now: Date.now, id: () => crypto.randomUUID() },
  nextBuilds: BatchInput[] = [],
) => {
  const explicit = validateDestinations(builds)
  const boundary = builds.length

  if (nextBuilds.length) {
    explicit.push(...validateDestinations(nextBuilds))
    if (new Set(explicit).size !== explicit.length) throw new Error('Choose a different slot for each build.')
    builds = [...builds, ...nextBuilds]
  }

  const now = runtime.now()

  const batch: Batch = {
    version: BATCH_VERSION,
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

    if (sockets.length > MAX_SOCKET_CHANGES) throw new Error('Build exceeds 60 socket changes including restorations.')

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
    const journal = openJournal(id, op, { ...store, recentPlans: async () => recent, storePlan: async () => {} })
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
    if (result.status !== 'preview')
      throw new Error(`Build ${i + 1} could not be previewed. ${JSON.stringify(result).slice(0, MAX_ERROR_DETAIL)}`)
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
