import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, gearSlots, listOwned, occupied, requireLoadout } from '../../domain/inventory/inventory.ts'
import { delay } from '../../shared/runtime.ts'
import { completeGear } from '../planning/replacements.ts'
import { resolveArtifacts } from '../planning/snapshot.ts'
import type { SpacePreferences } from '../planning/vault.ts'
import { adoptDirectSave, drift, unsettled } from './buildGuards.ts'
import { type Run, openRun } from './buildRun.ts'
import { equipBuild } from './equip.ts'
import { observation, observeGear, started } from './equipment.ts'
import { checkSocketSources, finishSockets, socketProblem } from './finishSockets.ts'
import { describeStyle, saveStyle } from './loadouts.ts'
import { type Journal, type Selection, persist, recentSaves } from './operations.ts'
import { planBuildSockets } from './planSockets.ts'
import { socketKey } from './socketChecks.ts'
import type { StepResult } from './step.ts'
import { releaseSources, simulateSwaps } from './swaps.ts'

const READBACK_WAIT_MS = 500
const FINAL_READBACK_WAIT_MS = 1_100

type Equipped = NonNullable<NonNullable<GearProfile['characterEquipment']>['data']>[string]['items']

// A queued build whose gear was already submitted: confirm it is on, then go straight to sockets or the save.
const resumeAfterEquip = async (run: Run, slot: number): Promise<StepResult> => {
  const { client, membership, equipComponents, characterId, journal, waiting, blocked, itemIds, sockets, save } = run
  const check = await client.profile<GearProfile>(membership, equipComponents)
  const slots = observation(check, characterId).slots

  if (!observeGear(journal.data, check)) return waiting('equipment', 0, 'Checking a conflicting equipment update.')
  if (Object.entries(slots).some(([name, id]) => journal.data.startGear?.[name] !== id && !itemIds.includes(id)))
    return blocked('equipment', 'Unexpected gear equipped. Preview again before changing it.')
  if (!itemIds.every((id) => Object.values(slots).includes(id))) return waiting('equipment')

  if (!sockets.length) {
    journal.data.verifyOnly = true
    return save(check)
  }

  if (JSON.stringify(requireLoadout(check, characterId, slot)) !== journal.data.sources?.slot)
    return blocked('save', 'Destination changed since preview.')
  const prepared = await planBuildSockets(client, membership, characterId, sockets, check, itemIds, journal)

  return finishSockets(run, prepared, check, true)
}

const previewReply = async (
  run: Run,
  p: {
    equipment: Awaited<ReturnType<typeof equipBuild>>
    prepared: Awaited<ReturnType<typeof planBuildSockets>>
    profile: GearProfile
    target?: ReturnType<typeof requireLoadout>
    equippedBefore: Equipped
    sourceChanges: NonNullable<Awaited<ReturnType<typeof simulateSwaps>>['changes']>
    presets?: Awaited<ReturnType<typeof saveStyle>>
  },
): Promise<StepResult> => {
  const { planning, journal, characterId, slot } = run
  const { equipment, prepared, profile, target, equippedBefore, sourceChanges, presets } = p

  if (planning && journal.data.batchId) journal.data.vaultMoves = equipment.vaultMoves
  const reserved = new Set((await recentSaves(journal)).map((op) => op.selection.slot))

  const emptySlots = profile.characterLoadouts?.data?.[characterId]?.loadouts.flatMap((row, i) =>
    occupied(row) || reserved.has(i + 1) ? [] : [i + 1],
  )

  await persist(journal)
  return {
    status: 'preview',
    vaultMoves: equipment.vaultMoves,
    armor: prepared.armor,
    releaseFirst: equipment.release,
    before: target && occupied(target) ? describeStyle(target) : undefined,
    gear: equipment.plan.map((p) => ({
      ...p,
      replaces: equippedBefore.find((i) => gearSlots[i.bucketHash] === p.slot && i.itemInstanceId !== p.itemId)?.itemInstanceId,
    })),
    sourceChanges,
    substitutions: journal.data.gearPlan?.substitutions,
    sockets: prepared.plan,
    slot,
    emptySlots,
    presets,
    appearance: presets && describeStyle(presets),
  }
}

export const applyBuild = async (
  client: BungieClient,
  membership: Membership,
  args: Selection & { preview: boolean },
  journal: Journal,
  byId: boolean,
  planning?: SpacePreferences,
): Promise<StepResult> => {
  const run = openRun(client, membership, args, journal, byId, planning)
  const { characterId, sockets, slot, overwrite, preview, itemIds, writes, deadline } = run
  const { blocked, waiting, save, read, equipComponents } = run

  if (!preview && journal.data.reconcileDirect && slot && !writes.save) await adoptDirectSave(journal, slot, itemIds)

  // A save guard already saw the approved set. During lag, re-read only
  // equipment, destination and requested plugs. Never re-plan a transfer.
  // Acknowledgement ends dispatch, never verification. In particular, don't
  // require seven independent GetItem caches to converge before running the
  // actual save guard. Unknown writes still go through reconciliation.
  if (
    !preview &&
    slot &&
    journal.data.batchId &&
    !writes.save &&
    sockets.some((s) => writes[socketKey(s)] === 'accepted') &&
    sockets.every(
      (s) => writes[socketKey(s)] === 'accepted' || (!writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] === s.plugHash),
    )
  ) {
    journal.data.verifyOnly = true
  }

  if (!preview && (writes.save || (journal.data.batchId && journal.data.verifyOnly))) return save()

  if (sockets.some(({ itemId }) => !itemIds.includes(itemId))) {
    return blocked('preview', 'Every socket change must target an item included in the build.')
  }

  const submitted = new Set([
    ...Object.values(journal.data.startGear ?? {}),
    ...(journal.data.equips ?? [])
      .filter((a) => a.characterId === characterId)
      .flatMap((a) => a.items.filter((i) => i.code === 1 || i.code === undefined).map((i) => i.itemId)),
  ])

  if (!preview && journal.data.batchId && started(journal.data, characterId) && slot && itemIds.every((id) => submitted.has(id)))
    return resumeAfterEquip(run, slot)
  let profile = await read()

  if (!preview && !observeGear(journal.data, profile)) {
    profile = await read()
    if (!observeGear(journal.data, profile)) return waiting('equipment', 0, 'Ignoring a stale or conflicting equipment read.')
  }

  const target = slot === undefined ? undefined : requireLoadout(profile, characterId, slot)

  if (target && occupied(target) && !overwrite) return blocked('save', 'The requested loadout slot is occupied.')
  const presets = slot && target ? await saveStyle(client, profile, characterId, slot, journal, itemIds) : undefined

  if (!journal.data.gearPlan && (preview || !byId) && !Object.keys(writes).length) {
    if (preview && !byId && !journal.data.batchId) {
      const [resolved] = await resolveArtifacts(client, membership, profile, characterId, [args])

      itemIds.splice(0, itemIds.length, ...resolved.itemIds)
      sockets.splice(0, sockets.length, ...resolved.sockets)
      journal.data.selection.sockets = sockets
    }

    journal.data.gearPlan = await completeGear(
      client,
      profile,
      characterId,
      itemIds,
      [],
      new Set([...(planning?.keep ?? []), ...(planning?.future ?? [])]),
      args.replacements,
    )
    itemIds.splice(0, itemIds.length, ...journal.data.gearPlan.itemIds)
    if (preview) journal.data.selection.itemIds = [...itemIds]
  }

  const replacements = journal.data.gearPlan?.replacements ?? args.replacements ?? []
  const owned = listOwned(profile)
  const sources = Object.fromEntries(itemIds.map((id) => [id, `${owned.get(id)?.characterId ?? ''}/${owned.get(id)?.location}`]))

  if (target) sources.slot = JSON.stringify(target)
  const equippedBefore = profile.characterEquipment?.data?.[characterId]?.items ?? []

  sources.equipped = JSON.stringify(
    equippedBefore
      .filter((i) => gearSlots[i.bucketHash])
      .map((i) => i.itemInstanceId)
      .sort(),
  )

  if (journal.data.sources && !preview) {
    const moved = drift(journal.data, journal.data.sources, sources, profile, owned, characterId, itemIds)

    if (moved) return blocked(...moved)
  }

  if (!journal.data.sources) {
    journal.data.sources = sources
    journal.data.startGear = observation(profile, characterId).slots
  }

  if (args.replacements?.length && !preview && !byId) return blocked('source', 'Preview the replacements and approve the exact plan ID.')
  if (replacements.length && !planning) profile = structuredClone(profile)
  const swapPlan = await simulateSwaps(client, membership, profile, characterId, itemIds, replacements, journal)

  if (!swapPlan.changes) return blocked('source', swapPlan.error!)
  const sourceChanges = swapPlan.changes

  if (!preview) {
    const open = unsettled(journal.data, owned, characterId, itemIds)

    if (open) return waiting(open[0], 0, open[1])
  }

  const equipment = await equipBuild(client, membership, characterId, itemIds, true, profile, journal, planning)

  if (equipment.pending) return waiting('transfer', 0, equipment.reason)
  if (!equipment.ready)
    return { status: 'blocked', stage: 'equipment', problems: equipment.problems, proposedMoves: equipment.proposedMoves }
  const prepare = () => planBuildSockets(client, membership, characterId, sockets, profile, itemIds, preview ? undefined : journal)
  let prepared = await prepare()

  if (prepared.lagging) return waiting('sockets', 0, prepared.lagging, true)
  if (!prepared.ready)
    return { status: 'blocked', stage: 'sockets', reason: socketProblem(prepared), armor: prepared.armor, problems: prepared.problems }
  const conflict = checkSocketSources(run, prepared, profile)

  if (conflict) return conflict
  journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map((p) => [socketKey(p), p.previousPlug]))
  const unavailable = prepared.plan.filter((p) => p.canInsert === false && !p.alreadyInstalled)

  if (unavailable.length) return { status: 'blocked', stage: 'sockets', unavailable, reason: socketProblem(prepared) }
  if (preview) return previewReply(run, { equipment, prepared, profile, target, equippedBefore, sourceChanges, presets })
  await persist(journal)
  const swapIssue = await releaseSources(client, membership, sourceChanges, journal, read)

  if (swapIssue) return swapIssue.pending ? waiting('source', 0, swapIssue.reason) : blocked('source', swapIssue.reason)
  if (sourceChanges.length) return { status: 'continue', stage: 'equipment', sourceChanges }
  const needsEquip = equipment.plan.some(({ from, needsTransfer }) => from !== 'equipped' || needsTransfer)

  if (needsEquip) {
    const applied = await equipBuild(client, membership, characterId, itemIds, false, profile, journal)

    if (applied.pending) return waiting('equipment', 0, applied.reason)
    if (!applied.complete) return { status: 'blocked', stage: 'equipment', ...applied }

    if (journal.data.batchId && slot && !sockets.length) {
      journal.data.verifyOnly = true
      return save()
    }

    if (!byId || Date.now() >= deadline) return { status: 'continue', stage: 'sockets', equipped: true, slot }

    for (const wait of journal.data.batchId ? [0] : [0, READBACK_WAIT_MS, FINAL_READBACK_WAIT_MS]) {
      if (wait) await delay(wait)
      profile = journal.data.batchId ? await client.profile<GearProfile>(membership, equipComponents) : await read()

      if (!observeGear(journal.data, profile)) {
        if (!journal.data.batchId && wait !== FINAL_READBACK_WAIT_MS) continue
        profile = await read()
        if (!observeGear(journal.data, profile)) return waiting('equipment', 0, 'Rechecking a conflicting equipment read.')
      }

      const equipped = new Set(profile.characterEquipment?.data?.[characterId]?.items.map((i) => i.itemInstanceId))

      if (itemIds.every((id) => equipped.has(id))) break
      if (journal.data.batchId || wait === FINAL_READBACK_WAIT_MS) return waiting('equipment')
    }

    prepared = await prepare()
  }

  return finishSockets(run, prepared, profile, needsEquip)
}
