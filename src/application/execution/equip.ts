import { Component } from '../../domain/components.ts'
import { actions } from '../../domain/actions.ts'
import { equipLimit, releaseOrder } from '../../domain/equipment/limits.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership, PendingProfile, ProfileReadError } from '../../domain/game.ts'
import {
  type GearProfile,
  type OwnedItem,
  gearSlots,
  inventoryComponents,
  itemDefinition,
  listOwned,
  requireCharacter,
  requireLoadout,
} from '../../domain/inventory/inventory.ts'
import { catalogDefinition, catalogVersion } from '../../domain/inventory/catalog.ts'
import { type Incoming, type SpacePreferences, type Step, type VaultMove, planTransfers } from '../planning/vault.ts'
import { observation, observeGear, sendEquipment } from './equipment.ts'
import { Journal, dispatch } from './operations.ts'
import { delay, message } from '../../shared/runtime.ts'
import { MINUTE_MS } from '../../shared/time.ts'

type EquipmentResult = {
  plan: { itemId: string; slot: string; name?: string; from: string; fromCharacter?: string; needsTransfer: boolean }[]
  transfers?: { itemId: string; to: string }[]
  results?: import('./operations.ts').EquipAttempt['items']
  release?: string[]
  vaultMoves?: VaultMove[]
  proposedMoves?: VaultMove[]
  problems?: { itemId: string; reason: string }[]
  preview?: boolean
  ready?: boolean
  complete?: boolean
  pending?: boolean
  error?: string
  reason?: string
  recheckInventory?: boolean
}
// One preflight for the entire approved sequence. The planner accounts for
// peak vault occupancy and the temporary hop between two characters.
async function preflight(
  client: BungieClient,
  membership: Membership,
  characterId: string,
  selected: Incoming[],
  steps: Step[],
  journal: Journal,
) {
  const op = journal.data
  if (
    (!op.batchId && !op.makeRoom) ||
    steps.some((s) => s.move && !op.vaultMoves?.includes(s.move) && !op.automaticMoves?.includes(s.move))
  )
    return 'Vault move requires an approved collection.'
  const live = await client.profile<GearProfile>(membership, [...inventoryComponents, Component.CharacterLoadouts, Component.ItemSockets])
  const destination = op.selection.slot
  if (destination && op.sources?.slot !== JSON.stringify(requireLoadout(live, characterId, destination)))
    return 'Destination changed before vaulting. Preview again.'
  const current = listOwned(live)
  for (const { item, moving, definition } of selected) {
    const actual = current.get(item.itemInstanceId)
    if (
      !actual ||
      actual.itemHash !== item.itemHash ||
      actual.location !== item.location ||
      actual.characterId !== item.characterId ||
      (moving && (actual.transferStatus ?? 0) & 3)
    )
      return `${definition.displayProperties?.name ?? item.itemInstanceId} changed location or eligibility. Preview again.`
  }
  if (op.latestGear && Object.entries(observation(live, characterId).slots).some(([slot, id]) => op.latestGear!.slots[slot] !== id))
    return 'Equipment changed before vaulting. Preview again.'
  const checked = await planTransfers(client, live, characterId, selected, op)
  if (checked.problem) return checked.problem.reason
  if (
    checked.waiting ||
    checked.steps.length !== steps.length ||
    steps.some(({ item, move }, i) => checked.steps[i].item.itemInstanceId !== item.itemInstanceId || checked.steps[i].move !== move)
  )
    return 'Inventory changed before vaulting. Review the new moves.'
}

export async function equipBuild(
  client: BungieClient,
  membership: Membership,
  characterId: string,
  itemIds: string[],
  preview: boolean,
  snapshot?: GearProfile,
  journal?: Journal,
  planning?: SpacePreferences,
  transferOnly = false,
): Promise<EquipmentResult> {
  const profile =
    snapshot ??
    (await client.profile<GearProfile>(
      membership,
      journal?.data.makeRoom ? [...inventoryComponents, Component.CharacterLoadouts] : inventoryComponents,
      'approval',
    ))
  const character = requireCharacter(profile, characterId)
  const owned = listOwned(profile)
  const bundled = (await client.catalogVersion?.()) === catalogVersion
  const gearDefinition = (hash: number) => (bundled && catalogDefinition(hash)) || client.definition(itemDefinition, hash)
  const problems: Array<{ itemId: string; reason: string }> = []
  const chosen = await Promise.all(
    [...new Set(itemIds)].map(async (id) => {
      const item = owned.get(id)
      if (!item) {
        problems.push({ itemId: id, reason: 'Not in this membership’s inventory.' })
        return
      }
      const definition = await gearDefinition(item.itemHash)
      const slot = gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash]
      if (!definition || !slot) {
        problems.push({ itemId: id, reason: 'Bungie did not identify an equippable build slot.' })
        return
      }
      if (definition.classType !== undefined && definition.classType < 3 && definition.classType !== character.classType) {
        problems.push({ itemId: id, reason: 'Not compatible with the selected class.' })
      }
      if (item.location === 'postmaster') problems.push({ itemId: id, reason: 'Retrieve it from the Postmaster first.' })
      const moving = item.characterId !== characterId
      if (slot === 'artifact' && moving) problems.push({ itemId: id, reason: 'Choose an artifact on the selected character.' })
      if (moving && (item.location === 'equipped' || (item.transferStatus ?? 0) & 2)) {
        problems.push({
          itemId: id,
          reason: 'This item cannot move from its current location. Unequip it on its current character if needed.',
        })
      }
      return { item, definition, slot, moving }
    }),
  )
  const selection = chosen.filter((row) => row !== undefined)
  const buildSlots = new Set<string>()
  for (const row of selection) {
    if (buildSlots.has(row.slot)) problems.push({ itemId: row.item.itemInstanceId, reason: `Multiple items target the ${row.slot} slot.` })
    buildSlots.add(row.slot)
  }

  const currentGear = await Promise.all(
    (profile.characterEquipment?.data?.[characterId]?.items ?? [])
      .filter((item) => {
        const slot = gearSlots[item.bucketHash]
        return !!slot
      })
      .map(async (item) => ({ item, definition: await gearDefinition(item.itemHash) })),
  )
  const retained = currentGear.filter((r) => !buildSlots.has(gearSlots[r.item.bucketHash]))
  const release = releaseOrder(currentGear, selection)
  for (const { item, definition } of currentGear) {
    const slot = gearSlots[item.bucketHash]
    if (!definition && selection.some((p) => equipLimit(p.definition))) {
      problems.push({ itemId: item.itemInstanceId!, reason: `Cannot verify the current ${slot} equip limit. Refresh the preview.` })
      continue
    }
  }
  const unique = new Map<string, string | undefined>()
  for (const { item, definition } of [...selection, ...retained]) {
    const label = equipLimit(definition)
    if (!label) continue
    if (unique.has(label)) {
      const bucket = definition?.inventory?.bucketTypeHash ?? item.bucketHash
      const replacement = [...owned.values()].find((i) => {
        if (i.location === 'equipped' || i.location === 'postmaster' || (i.characterId !== characterId && (i.transferStatus ?? 0) & 2))
          return false
        const alt = catalogDefinition(i.itemHash)
        return (
          alt &&
          alt.inventory?.bucketTypeHash === bucket &&
          !equipLimit(alt) &&
          (alt.classType === 3 || alt.classType === character.classType)
        )
      })
      const suggestion = replacement
        ? ` Consider ${catalogDefinition(replacement.itemHash)?.displayProperties?.name} (${replacement.itemInstanceId}) and preview again.`
        : ' Select a compatible replacement and preview again.'
      problems.push({
        itemId: item.itemInstanceId ?? '',
        reason: `This selection conflicts with ${unique.get(label) ?? 'another item'} in the final equipped set.${suggestion}`,
      })
    }
    unique.set(label, definition?.displayProperties?.name)
  }
  const plan = selection.map(({ item, definition, slot, moving }) => ({
    itemId: item.itemInstanceId,
    name: definition.displayProperties?.name,
    slot,
    from: item.location,
    fromCharacter: item.characterId,
    needsTransfer: moving,
  }))
  if (problems.length) return { preview, ready: false, plan, problems, release }
  const space = await planTransfers(client, profile, characterId, selection, journal?.data, planning)
  if (space.waiting) return { plan, pending: true, reason: space.waiting }
  if (space.problem) return { preview, ready: false, plan, problems: [space.problem], proposedMoves: space.proposed, release }
  const vaultMoves = space.steps.flatMap((s) => s.move ?? [])
  if (preview) return { preview, ready: true, plan, problems, release, vaultMoves }
  const log =
    journal ??
    new Journal(
      'direct',
      {
        membershipId: membership.membershipId,
        selection: { characterId, itemIds, sockets: [], overwrite: false },
        expiresAt: Date.now() + MINUTE_MS,
        writes: {},
      },
      { storePlan: async () => {}, getPlan: async () => undefined },
    )

  const transfers: Array<{ itemId: string; to: string }> = []
  try {
    if (vaultMoves.length) {
      if (log.data.makeRoom) {
        const added = vaultMoves.filter((m) => !log.data.vaultMoves?.includes(m) && !log.data.automaticMoves?.includes(m))
        if (added.length) {
          ;(log.data.automaticMoves ??= []).push(...added)
          await log.persist()
        }
      }
      const problem = await preflight(client, membership, characterId, selection, space.steps, log)
      if (problem) return { complete: false, plan, transfers, reason: problem }
    }
    // Each mutation still has its own durable intent, cancellation gate and
    // acknowledgement. Stop immediately on refusal or uncertain delivery.
    for (const { item, move } of space.steps) {
      if (move) {
        await transfer(client, membership, { itemInstanceId: move.itemId, itemHash: move.itemHash }, characterId, true, log)
        transfers.push({ itemId: move.itemId, to: 'vault' })
      }
      if (item.location === 'inventory' && item.characterId) {
        await transfer(client, membership, item, item.characterId, true, log)
        transfers.push({ itemId: item.itemInstanceId, to: 'vault' })
        await delay(250)
      }
      await transfer(client, membership, item, characterId, false, log)
      transfers.push({ itemId: item.itemInstanceId, to: characterId })
      await delay(250)
    }
    // A successful withdrawal into a free slot has no outgoing dependency.
    // Keep a full reconciliation barrier for deposits and cross-character hops.
    const withdrawalsOnly = transfers.every((t) => t.to === characterId && log.data.writes[`transfer:${t.itemId}`] === 'accepted')
    if ((log.data.batchId || log.data.makeRoom) && transfers.length && !withdrawalsOnly) {
      const updated = await client.profile<GearProfile>(membership, [
        ...inventoryComponents,
        Component.CharacterLoadouts,
        Component.ItemSockets,
      ])
      const after = listOwned(updated)
      const pending = (reason: string) => ({ complete: false, pending: true, plan, transfers, reason })
      for (const move of vaultMoves) {
        if (after.get(move.itemId)?.location !== 'vault') return pending(`Checking whether ${move.name} reached the vault.`)
        ;(log.data.vaulted ??= []).push(move.itemId)
      }
      for (const { item } of space.steps) {
        const exact = after.get(item.itemInstanceId)
        if (exact?.characterId !== characterId || exact.location !== 'inventory')
          return pending(`Checking the transfer of ${plan.find((p) => p.itemId === item.itemInstanceId)?.name ?? item.itemInstanceId}.`)
      }
      const target = log.data.selection.slot
      if (target && log.data.sources?.slot !== JSON.stringify(requireLoadout(updated, characterId, target)))
        return { complete: false, plan, transfers, reason: 'Destination changed after transfers. Preview again.' }
      if (
        log.data.latestGear &&
        Object.entries(observation(updated, characterId).slots).some(([slot, id]) => log.data.latestGear!.slots[slot] !== id)
      )
        return { complete: false, plan, transfers, reason: 'Equipment changed during transfers. Preview again.' }
      if (!observeGear(log.data, updated)) return pending('Checking equipment after transfers.')
      await log.persist()
    }
    if (transferOnly) return { complete: true, plan, transfers }
    const result = await sendEquipment(client, membership, characterId, plan, release, log)
    if (!result.complete || !release.length) return { ...result, plan, transfers }
    // Every release must have a positive per-instance result. Advance the
    // approved working set only. The independent save guard still reads Bungie.
    if (log.data.batchId && release.every((id) => result.results.some((i) => i.itemId === id && i.code === 1))) {
      const working = plan.map((p) => (release.includes(p.itemId) ? { ...p, from: 'equipped' } : p))
      const rest = await sendEquipment(client, membership, characterId, working, [], log)
      return { ...rest, plan, transfers, results: [...result.results, ...rest.results] }
    }
    const after = await client.profile<GearProfile>(
      membership,
      log.data.batchId ? [...inventoryComponents, Component.CharacterLoadouts, Component.ItemSockets] : inventoryComponents,
    )
    const slots = observation(after, characterId).slots
    if (!release.every((id) => slots[plan.find((p) => p.itemId === id)!.slot] === id))
      return {
        ...result,
        complete: false,
        pending: true,
        plan,
        transfers,
        reason: 'Verifying the replacement before equipping the new Exotic.',
      }
    const rest = await equipBuild(client, membership, characterId, itemIds, false, after, log)
    return { ...rest, transfers: [...transfers, ...(rest.transfers ?? [])], results: [...result.results, ...(rest.results ?? [])] }
  } catch (error) {
    if (
      error instanceof ProfileReadError ||
      error instanceof PendingProfile ||
      (error instanceof BungieThrottle && journal?.data.batchId) ||
      (error instanceof BungieRejection && error.code === 1642 && journal?.data.batchId)
    )
      throw error
    const uncertainTransfer = Object.entries(log.data.writes).find(
      ([key, status]) => status === 'sent' && (key.startsWith('vault:') || key.startsWith('transfer:')),
    )
    if (uncertainTransfer)
      return {
        complete: false,
        pending: true,
        plan,
        transfers,
        reason: `Checking the location of ${uncertainTransfer[0].split(':')[1]}. Transfer delivery is uncertain.`,
      }
    const uncertain = vaultMoves.find((m) => log.data.writes[`vault:${m.itemId}`] && !log.data.vaulted?.includes(m.itemId))
    if (uncertain)
      return {
        complete: false,
        pending: true,
        plan,
        transfers,
        reason: `Checking the vault for ${uncertain.name} after an uncertain response. No repeat transfer.`,
      }
    return { complete: false, plan, transfers, error: message(error), recheckInventory: true }
  }
}

export function transfer(
  client: BungieClient,
  membership: Membership,
  item: Pick<OwnedItem, 'itemHash' | 'itemInstanceId'>,
  characterId: string,
  toVault: boolean,
  journal?: Journal,
) {
  return dispatch(client, journal, (toVault ? 'vault:' : 'transfer:') + item.itemInstanceId, {
    path: actions.transfer,
    body: {
      itemReferenceHash: item.itemHash,
      itemId: item.itemInstanceId,
      stackSize: 1,
      transferToVault: toVault,
      characterId,
      membershipType: membership.membershipType,
    },
  })
}
