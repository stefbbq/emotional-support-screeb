import { TRANSFER_BLOCKED } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import { actions } from '../../domain/actions.ts'
import { completeGear } from '../planning/replacements.ts'
import { releaseSources, simulateSwaps } from './swaps.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  artifactBucket,
  gearSlots,
  inventoryComponents,
  itemDefinition,
  listOwned,
  occupied,
  requireCharacter,
  requireLoadout,
  usableId,
} from '../../domain/inventory/inventory.ts'
import { type Journal, type OperationStorage, operation, persist, send } from './operations.ts'
import type { SocketChange } from '../planning/sockets.ts'
import { planTransfers } from '../planning/vault.ts'
import { setBuildSockets } from './changeSockets.ts'
import { equipBuild, transfer } from './equip.ts'
import { checkEquipped } from './save.ts'

type Target = { membershipId?: string; characterId: string }

export const transferOne = async (
  client: BungieClient,
  state: OperationStorage,
  args: Target & { itemId: string; toVault: boolean; makeRoom?: boolean },
) => {
  const membership = await client.membership(args.membershipId)
  const read = () => client.profile<GearProfile>(membership, [...inventoryComponents, Component.CharacterLoadouts], 'approval')
  const profile = await read()

  requireCharacter(profile, args.characterId)
  const items = args.toVault ? profile.characterInventories?.data?.[args.characterId]?.items : profile.profileInventory?.data?.items
  const item = items?.find((item) => item.itemInstanceId === args.itemId)

  if (!item) throw new Error('The requested item is not in the source inventory.')
  const source = listOwned(profile).get(args.itemId)

  if (!source || source.location === 'postmaster' || (source.transferStatus ?? 0) & TRANSFER_BLOCKED)
    throw new Error('Item is unavailable for transfer.')
  const definition = await client.definition(itemDefinition, source.itemHash)

  if (!definition || definition.nonTransferrable) throw new Error('Unable to verify transfer eligibility.')
  if (definition.inventory?.bucketTypeHash === artifactBucket)
    throw new Error('Use an artifact on this character. Artifacts cannot be vaulted here.')

  const journal = await operation(
    state,
    membership,
    { characterId: args.characterId, itemIds: [args.itemId], sockets: [], overwrite: false },
    undefined,
    args.toVault ? 'deposit' : 'withdraw',
  )

  const op = journal.data

  if (op.completed) {
    op.completed = false
    op.writes = {}
    delete op.automaticMoves
  }

  const pending = { status: 'pending', operationId: journal.id, reason: 'Checking the previous vault move. Do not repeat it.' }

  if (!args.toVault && !op.writes[`transfer:${args.itemId}`]) {
    const slot = gearSlots[definition.inventory?.bucketTypeHash ?? 0]
    const selected = [{ item: source, definition, slot, moving: true }]

    op.makeRoom = args.makeRoom === true
    const plan = await planTransfers(client, profile, args.characterId, selected, op)

    if (plan.waiting) return pending
    if (plan.problem) return { status: 'blocked', ...plan.problem }
    const move = plan.steps[0]?.move

    if (move) {
      op.automaticMoves = [move]
      const live = await read()
      const checked = await planTransfers(client, live, args.characterId, selected, op)
      const incoming = listOwned(live).get(args.itemId)

      if (
        checked.problem ||
        checked.steps[0]?.move !== move ||
        incoming?.location !== 'vault' ||
        incoming.itemHash !== source.itemHash ||
        (incoming.transferStatus ?? 0) & TRANSFER_BLOCKED
      )
        return { status: 'blocked', reason: 'Inventory changed before vaulting. Check space again.' }
      await transfer(client, membership, { itemInstanceId: move.itemId, itemHash: move.itemHash }, args.characterId, true, journal)
    }
  }

  const key = (args.toVault ? 'vault:' : 'transfer:') + args.itemId

  if (!journal.data.writes[key]) await transfer(client, membership, source, args.characterId, args.toVault, journal)
  const inventory = listOwned(await client.profile<GearProfile>(membership, inventoryComponents))
  const actual = inventory.get(args.itemId)
  const moved = op.automaticMoves?.[0]

  if (moved && op.writes[`vault:${moved.itemId}`] && inventory.get(moved.itemId)?.location !== 'vault') return pending
  if (args.toVault ? actual?.location !== 'vault' : actual?.characterId !== args.characterId)
    return { status: 'pending', operationId: journal.id, reason: 'Confirm the destination before another transfer.' }
  journal.data.completed = true
  await persist(journal)
  return {
    itemId: args.itemId,
    vaulted: moved && op.writes[`vault:${moved.itemId}`] ? moved : undefined,
    transferredTo: args.toVault ? 'vault' : args.characterId,
  }
}

// Direct equips and saved loadouts use the same preflight as a collection.
// An accepted donor equip is never evidence that a weapon is transferable.
const prepareGear = async (client: BungieClient, member: Membership, journal: Journal, profile: GearProfile, preview: boolean) => {
  const op = journal.data,
    { characterId, itemIds } = op.selection

  const plan = (op.gearPlan ??= await completeGear(client, profile, characterId, itemIds))

  if (!plan.replacements.length) return { profile, plan }
  const draft = structuredClone(profile)
  const simulated = await simulateSwaps(client, member, draft, characterId, plan.itemIds, plan.replacements, journal)

  if (!simulated.changes) return { profile, plan, issue: { ready: false, reason: simulated.error } }
  if (!simulated.changes.length) return { profile, plan }
  const check = await equipBuild(client, member, characterId, plan.itemIds, true, draft, journal)

  if (!check.ready || preview) return { profile, plan, issue: { ...check, sourceChanges: simulated.changes } }
  const read = () => client.profile<GearProfile>(member, [...inventoryComponents, Component.CharacterLoadouts], 'approval')
  const issue = await releaseSources(client, member, simulated.changes, journal, read)

  if (issue) return { profile, plan, issue }

  const fresh = await read(),
    owned = listOwned(fresh)

  if (
    simulated.changes.some(
      (s) =>
        owned.get(s.replacementId)?.location !== 'equipped' ||
        owned.get(s.replacementId)?.characterId !== s.characterId ||
        owned.get(s.equippedId)?.characterId !== s.characterId ||
        owned.get(s.equippedId)?.location !== 'inventory',
    )
  )
    return { profile, plan, issue: { pending: true, reason: 'Checking the replacement on the other character. Continue the same equip.' } }
  return { profile: fresh, plan }
}

export const equipCarried = async (client: BungieClient, state: OperationStorage, args: Target & { itemIds: string[] }) => {
  const result = await equipSelection(client, state, { ...args, preview: false })

  return { ...result, success: 'verification' in result && result.verification?.matches === true }
}

export const equipSlot = async (client: BungieClient, state: OperationStorage, args: Target & { slot: number }) => {
  const membership = await client.membership(args.membershipId)
  const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, Component.CharacterLoadouts], 'approval')

  if (!occupied(requireLoadout(profile, args.characterId, args.slot))) throw new Error('That loadout slot is empty.')

  const itemIds = requireLoadout(profile, args.characterId, args.slot)
    .items.map((i) => i.itemInstanceId)
    .filter(usableId)

  const journal = await operation(
    state,
    membership,
    { characterId: args.characterId, itemIds, slot: args.slot, sockets: [], overwrite: false },
    undefined,
    'loadout',
  )

  const op = journal.data

  if (op.completed)
    Object.assign(op, {
      completed: false,
      writes: {},
      automaticMoves: [],
      vaulted: [],
      sources: undefined,
      gearPlan: undefined,
      equips: [],
    })
  const row = JSON.stringify(requireLoadout(profile, args.characterId, args.slot))

  if (op.sources?.slot && op.sources.slot !== row) throw new Error('The saved loadout changed. Check the slot again.')
  op.sources = { slot: row }
  op.makeRoom = true
  const owned = listOwned(profile)

  if (!op.writes.loadout && itemIds.some((id) => owned.get(id)?.characterId !== args.characterId)) {
    const prepared = await prepareGear(client, membership, journal, profile, false)

    if (prepared.issue) return prepared.issue
    if (JSON.stringify(requireLoadout(prepared.profile, args.characterId, args.slot)) !== row)
      throw new Error('The saved loadout changed during the source swap. Check the slot again.')
    // Let Bungie apply the saved sockets and equipment together. Pre-stage
    // the exact gear only when a full bucket requires a swap.
    const plan = await equipBuild(client, membership, args.characterId, itemIds, true, prepared.profile, journal)

    if (!plan.ready) return plan

    if (plan.vaultMoves?.length || op.automaticMoves?.length || plan.plan.some((r) => r.needsTransfer && r.fromCharacter)) {
      const staged = await equipBuild(client, membership, args.characterId, itemIds, false, prepared.profile, journal, undefined, true)

      if (!staged.complete) return staged
      const fresh = await client.profile<GearProfile>(membership, [Component.Characters, Component.CharacterLoadouts])

      if (JSON.stringify(requireLoadout(fresh, args.characterId, args.slot)) !== row)
        throw new Error('The saved loadout changed during transfers. Check the slot again.')
    }
  }

  if (!journal.data.writes.loadout)
    await send(journal, client, 'loadout', {
      path: actions.equipLoadout,
      body: {
        characterId: args.characterId,
        membershipType: membership.membershipType,
        loadoutIndex: args.slot - 1,
      },
    })
  const live = await client.profile<GearProfile>(membership, [Component.Characters, Component.CharacterEquipment])
  const verified = await checkEquipped(client, membership, live, args.characterId, { itemIds })

  if (!verified.matches) return { status: 'pending', operationId: journal.id, verification: verified }
  journal.data.completed = true
  await persist(journal)
  return { equippedSlot: args.slot, characterId: args.characterId, vaulted: op.vaulted, sourceChanges: op.gearPlan?.replacements }
}

export const setSockets = async (
  client: BungieClient,
  state: OperationStorage,
  args: Target & { changes: SocketChange[]; preview: boolean; expected?: Record<string, number> },
) => {
  const membership = await client.membership(args.membershipId)

  if (args.preview) return setBuildSockets(client, membership, args.characterId, args.changes, true)

  const journal = await operation(
    state,
    membership,
    { characterId: args.characterId, itemIds: [...new Set(args.changes.map((c) => c.itemId))], sockets: args.changes, overwrite: false },
    undefined,
    'sockets',
  )

  if (journal.data.completed) {
    journal.data.writes = {}
    journal.data.completed = false
    delete journal.data.previousPlugs
  }

  return setBuildSockets(client, membership, args.characterId, args.changes, false, journal, args.expected)
}

export const equipSelection = async (
  client: BungieClient,
  state: OperationStorage,
  args: Target & { itemIds: string[]; preview: boolean },
) => {
  const membership = await client.membership(args.membershipId)
  const selection = { characterId: args.characterId, itemIds: args.itemIds, sockets: [], overwrite: false }
  const journal = await operation(state, membership, selection, undefined, 'equip')

  if (journal.data.completed) {
    Object.assign(journal.data, { completed: false, equips: [], writes: {}, automaticMoves: [], vaulted: [], gearPlan: undefined })
  }

  journal.data.makeRoom = true
  const snapshot = await client.profile<GearProfile>(membership, [...inventoryComponents, Component.CharacterLoadouts], 'approval')
  const { profile, plan, issue } = await prepareGear(client, membership, journal, snapshot, args.preview)
  const equipped = new Set(profile.characterEquipment?.data?.[args.characterId]?.items.map((i) => i.itemInstanceId))

  const summary = {
    sourceChanges: plan.replacements,
    substitutions: plan.substitutions,
    alreadyEquipped: args.itemIds.filter((id) => equipped.has(id)),
  }

  if (issue) return { ...summary, ...issue }
  const applied = await equipBuild(client, membership, args.characterId, plan.itemIds, args.preview, profile, journal)

  if (applied.complete) {
    const live = await client.profile<GearProfile>(membership, [Component.Characters, Component.CharacterEquipment])
    const verification = await checkEquipped(client, membership, live, args.characterId, plan)

    if (!verification.matches)
      return {
        ...summary,
        ...applied,
        complete: false,
        pending: true,
        verification,
        reason: 'Checking equipment. Do not repeat accepted items.',
      }
    journal.data.completed = true
    await persist(journal)
    return { ...summary, ...applied, verification, vaulted: journal.data.vaulted }
  }

  return { ...summary, ...applied }
}
