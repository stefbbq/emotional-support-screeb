import { Component } from '../../domain/components.ts'
import { type BungieClient, PendingProfile } from '../../domain/game.ts'
import { type GearProfile, inventoryComponents, listOwned, occupied } from '../../domain/inventory/inventory.ts'
import type { SocketChange } from '../planning/sockets.ts'
import { applyBuild } from './crafting.ts'
import { type Appearance, customize, verifyLoadout } from './loadouts.ts'
import { type OperationStorage, type Selection, operation, persist } from './operations.ts'
import { type BuildSelection, checkEquipped, saveBuild } from './save.ts'

const RETRY_AFTER_MS = 2_000

// The use cases behind the build and loadout tools a player runs in the foreground. Each resolves the account,
// finds or opens the plan's journal and hands over to the step that does the work.

// Plan storage, plus previews nobody has approved yet and a way to refuse while a queued collection is using a slot.
export type BuildStore = {
  previews: OperationStorage
  batch: { checkIdle(target?: { membershipId: string; characterId: string; slot: number }): Promise<void> }
} & OperationStorage

type Target = { membershipId?: string; characterId: string }

export type BuildRequest = {
  planId?: string
  preview: boolean
  itemIds?: string[]
  sockets?: SocketChange[]
  replacements?: Selection['replacements']
  slot?: number
  firstEmpty?: boolean
  overwrite?: boolean
  appearance?: Appearance
  activity?: string
  artifact?: 'auto' | 'keep'
} & Target

// Previews a build, or runs one that was previewed. Running takes only the plan ID, so what runs is what was shown.
export const runBuild = async (client: BungieClient, state: BuildStore, args: BuildRequest) => {
  const member = await client.membership(args.membershipId)
  const { characterId, planId, preview, itemIds, sockets, replacements, overwrite, firstEmpty } = args

  if (
    planId &&
    (args.activity || args.artifact || itemIds || sockets || replacements || args.slot || overwrite || firstEmpty || args.appearance)
  )
    throw new Error('Send just the plan ID, character, membership and preview flag. Preview changes as a new build.')
  let slot = args.slot

  if (firstEmpty) {
    if (!preview || slot || overwrite) throw new Error('Resolve the first empty slot in preview, then use that plan ID.')
    const profile = await client.profile<GearProfile>(member, [Component.Characters, Component.CharacterLoadouts])

    const recent = ((await state.recentPlans?.()) ?? []).filter(
      (op) =>
        op.membershipId === member.membershipId && op.selection.characterId === characterId && op.writes.save && op.expiresAt > Date.now(),
    )

    const index = profile.characterLoadouts?.data?.[characterId]?.loadouts.findIndex(
      (row, i) => !occupied(row) && !recent.some((op) => op.selection.slot === i + 1),
    )

    if (index === undefined || index < 0) return { status: 'blocked', reason: 'No available empty slot.' }
    slot = index + 1
  }

  const selection = itemIds && {
    characterId,
    itemIds,
    sockets: sockets ?? [],
    slot,
    overwrite: overwrite ?? false,
    activity: args.activity,
    artifact: args.artifact,
    replacements,
    appearance: args.appearance,
  }

  const storage = preview
    ? state.previews
    : { ...state, getPlan: async (id: string) => (await state.getPlan(id)) ?? state.previews.getPlan(id) }

  const journal = await operation(storage, member, selection, planId, false, preview)

  if (!preview && (!planId || !journal.data.approvedForeground)) throw Error('A preview is required.')
  if (journal.data.batchId) throw new Error('Use batch controls for a queued build.')
  if (preview) journal.data.makeRoom = true
  if (!preview && journal.data.selection.slot)
    await state.batch.checkIdle({ membershipId: member.membershipId, characterId, slot: journal.data.selection.slot })
  if (journal.data.selection.characterId !== characterId) throw new Error('Plan belongs to a different character.')
  if (journal.data.completed && !journal.data.writes.save) return { status: 'applied', planId: journal.id, alreadyCompleted: true }

  try {
    const result = await applyBuild(client, member, { ...journal.data.selection, preview }, journal, !!planId)

    if (preview && result.status === 'preview') {
      journal.data.approvedForeground = true
      await persist(journal)
    }

    if (['saved', 'applied'].includes(result.status)) {
      journal.data.completed = true
      await persist(journal)
    }

    return {
      ...result,
      vaulted: journal.data.automaticMoves?.filter((m) => journal.data.vaulted?.includes(m.itemId)),
      equips: journal.data.equips,
      planId: journal.id,
      expiresAt: journal.data.expiresAt,
      writes: journal.data.writes,
    }
  } catch (error) {
    if (error instanceof PendingProfile)
      return {
        status: 'waiting',
        planId: journal.id,
        writes: journal.data.writes,
        reason: error.message,
        freshness: error.details,
        retryAfterMs: RETRY_AFTER_MS,
      }
    return {
      status: 'blocked',
      planId: journal.id,
      writes: journal.data.writes,
      reason: error instanceof Error ? error.message : 'Check current gear and slot before resuming.',
    }
  }
}

// Reads back what an earlier operation asked for. Never writes, and never extends the plan.
export const verifyOperation = async (
  client: BungieClient,
  state: OperationStorage,
  args: { membershipId?: string; operationId: string },
) => {
  const member = await client.membership(args.membershipId)
  const journal = await operation({ ...state, storePlan: async () => {} }, member, undefined, args.operationId)
  const { writes, selection } = journal.data

  if (writes.save) return verifyLoadout(client, member, journal)
  const profile = await client.profile<GearProfile>(member, inventoryComponents)
  const itemId = selection.itemIds[0]

  if (
    selection.itemIds.length === 1 &&
    !selection.slot &&
    !journal.data.gearPlan &&
    (writes[`vault:${itemId}`] || writes[`transfer:${itemId}`])
  ) {
    const row = listOwned(profile).get(itemId)

    const verified = writes[`vault:${itemId}`]
      ? row?.location === 'vault'
      : row?.characterId === selection.characterId && ['inventory', 'equipped'].includes(row.location)

    return { operationId: journal.id, status: verified ? 'confirmed' : 'pending', itemId, location: row?.location }
  }

  const verification = await checkEquipped(client, member, profile, selection.characterId, selection)

  return { operationId: journal.id, status: verification.matches ? 'confirmed' : 'pending', verification }
}

// Saves what the character is wearing into a slot.
export const saveSlot = async (
  client: BungieClient,
  state: BuildStore,
  args: Target & { slot: number; overwrite: boolean; appearance?: Appearance; expectedSubclass?: string; expected?: BuildSelection },
) => {
  const member = await client.membership(args.membershipId)

  await state.batch.checkIdle({ membershipId: member.membershipId, characterId: args.characterId, slot: args.slot })

  const journal = await operation(
    state,
    member,
    {
      characterId: args.characterId,
      slot: args.slot,
      overwrite: args.overwrite,
      expectedSubclass: args.expectedSubclass,
      appearance: args.appearance,
      itemIds: args.expected?.itemIds ?? [],
      sockets: args.expected?.sockets ?? [],
    },
    undefined,
    true,
  )

  return saveBuild(client, member, args.characterId, args.slot, args.overwrite, args.expected, journal)
}

// Renames or restyles a saved slot without touching its gear.
export const customizeSlot = async (
  client: BungieClient,
  state: BuildStore,
  args: Target & { slot: number; appearance: Appearance; preview: boolean },
) => {
  const member = await client.membership(args.membershipId)

  await state.batch.checkIdle({ membershipId: member.membershipId, characterId: args.characterId, slot: args.slot })

  const journal = await operation(
    state,
    member,
    { characterId: args.characterId, slot: args.slot, appearance: args.appearance, itemIds: [], sockets: [], overwrite: false },
    undefined,
    'customize',
  )

  return customize(client, member, journal, args.preview)
}
