import { Component } from '../../domain/components.ts'
import { actions } from '../../domain/actions.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  artifactBucket,
  inventoryComponents,
  itemDefinition,
  postmasterBucket,
  requireCharacter,
} from '../../domain/inventory/inventory.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { type SocketChange, socketChoices } from '../planning/sockets.ts'
import { type Journal, dispatch } from './operations.ts'
import { assessPiece } from '../planning/armor-advice.ts'
import { armorMod } from '../planning/armor.ts'
import { delay, message } from '../../shared/runtime.ts'

const RETRY_AFTER_MS = 2_000
const WRITE_SPACING_MS = 550

export function socketKey(change: SocketChange) {
  return `socket:${change.itemId}:${change.socketIndex}`
}

// A single post-equip profile can contain every input for a piece. Use it
// only when the exact instance, old plugs, previous writes and eligibility
// agree. Otherwise leave the ordinary item lookup and conflict checks intact.
function equippedDetails(
  profile: GearProfile,
  characterId: string,
  id: string,
  changes: SocketChange[],
  journal?: Journal,
): ItemDetails | undefined {
  const op = journal?.data
  if (!op?.batchId || !op.lastWriteAt || !(Date.parse(profile.responseMintedTimestamp ?? '') > op.lastWriteAt)) return
  const row = profile.characterEquipment?.data?.[characterId]?.items.find((i) => i.itemInstanceId === id)
  const sockets = profile.itemComponents?.sockets?.data?.[id]
  const instance = profile.itemComponents?.instances?.data?.[id]
  const reusable = profile.itemComponents?.reusablePlugs?.data?.[id]
  if (!row || !sockets || !instance || !reusable) return
  for (const s of changes) {
    if (s.itemId !== id) continue
    const key = socketKey(s),
      current = sockets.sockets[s.socketIndex]
    if (!current || current.isEnabled !== true || current.isVisible === false || op.writes[key] === 'sent') return
    if (current.plugHash === s.plugHash) continue
    if (op.writes[key] || current.plugHash !== op.previousPlugs?.[key]) return
    if (armorMod(s.plugHash) && !instance.energy) return
    const choice = reusable.plugs[s.socketIndex]?.find((p) => p.plugItemHash === s.plugHash)
    if (choice?.canInsert !== true || choice.insertFailIndexes?.length) return
  }
  return { item: { data: row }, sockets: { data: sockets }, instance: { data: instance }, reusablePlugs: { data: reusable } }
}

export async function planBuildSockets(
  client: BungieClient,
  membership: Membership,
  characterId: string,
  changes: SocketChange[],
  profile: GearProfile,
  plannedItems: string[] = [],
  journal?: Journal,
) {
  const target = requireCharacter(profile, characterId)
  // Use journaled acknowledgements only to prune scheduling work. Keep all
  // sockets on a partially finished item together for energy and eligibility.
  // The independent save guard always receives the complete selection.
  if (journal?.data.batchId && journal.data.selection.slot && changes.length) {
    const { writes, previousPlugs } = journal.data
    const unfinished = new Set(
      changes
        .filter((c) => {
          const key = socketKey(c)
          return writes[key] === 'sent' || (!writes[key] && previousPlugs?.[key] !== c.plugHash)
        })
        .map((c) => c.itemId),
    )
    const acknowledged = new Set(changes.filter((c) => writes[socketKey(c)] === 'accepted').map((c) => c.itemId))
    changes = changes.filter((c) => unfinished.has(c.itemId) || !acknowledged.has(c.itemId))
  }
  // GetItem can retain the previous owner after a transfer. Use the character inventory for location.
  const carriedItems = new Set(
    [...(profile.characterEquipment?.data?.[characterId]?.items ?? []), ...(profile.characterInventories?.data?.[characterId]?.items ?? [])]
      .filter((item) => item.bucketHash !== postmasterBucket)
      .map((item) => item.itemInstanceId),
  )
  for (const id of plannedItems) carriedItems.add(id)
  const itemIds = [...new Set(changes.map(({ itemId }) => itemId))].filter((id) => carriedItems.has(id))
  const loaded = new Map(
    await Promise.all(
      itemIds.map(async (id) => {
        const item =
          equippedDetails(profile, characterId, id, changes, journal) ??
          (await client.item<ItemDetails>(membership, id, [
            Component.ItemInstances,
            Component.ItemSockets,
            Component.ItemCommonData,
            Component.ItemReusablePlugs,
          ]))
        const hash = item.item?.data?.itemHash
        const definition = hash ? await client.definition(itemDefinition, hash) : undefined
        return [id, { item, definition }] as const
      }),
    ),
  )
  // Check the raw observations before eligibility or energy calculations can
  // turn a prior build's sockets into a misleading permanent refusal.
  let lagging: string | undefined
  const history = journal?.data.socketHistory
  if (history)
    for (const c of changes) {
      const key = socketKey(c)
      const prior = history[key]
      if (!prior?.length) continue
      const before = journal!.data.previousPlugs?.[key]
      const item = loaded.get(c.itemId)?.item.sockets?.data?.sockets[c.socketIndex]?.plugHash
      const gear = profile.itemComponents?.sockets?.data?.[c.itemId]?.sockets[c.socketIndex]?.plugHash
      const old = (hash?: number | null) => hash && hash !== before && hash !== c.plugHash && prior.includes(hash)
      if (old(item) || old(gear) || (item != null && gear != null && item !== gear && (prior.includes(item) || prior.includes(gear)))) {
        lagging = `An earlier build is still visible on item ${c.itemId}, socket ${c.socketIndex}. Checking again.`
        break
      }
    }
  const seen = new Set<string>()
  const plan = []
  const problems = []
  // GetItem may lag a successful insert. Keep same-item dependencies (including
  // energy costs) together, but let other equipped pieces make progress.
  const pending = []
  const deferred = new Set<string>()
  if (journal)
    for (const change of changes) {
      const key = socketKey(change)
      const sent = journal.data.writes[key]
      if (!sent) continue
      const socket = loaded.get(change.itemId)?.item.sockets?.data?.sockets[change.socketIndex]
      if (socket?.plugHash === change.plugHash) {
        if (sent === 'sent' && journal.data.batchId) journal.data.writes[key] = 'accepted'
        continue
      }
      if (!socket) {
        pending.push({ ...change, sent })
        deferred.add(change.itemId)
        continue
      }
      if (journal.data.previousPlugs?.[key] !== (socket.plugHash ?? null)) {
        problems.push({ ...change, reason: 'The socket now holds a different plug than the preview or requested change. Preview again.' })
        continue
      }
      pending.push({ ...change, sent })
      deferred.add(change.itemId)
    }
  for (const change of changes) {
    if (deferred.has(change.itemId)) continue
    const row = loaded.get(change.itemId)
    const name = row?.definition?.displayProperties?.name
    const socket = row?.item.sockets?.data?.sockets[change.socketIndex]
    const key = `${change.itemId}:${change.socketIndex}`
    if (seen.has(key)) {
      problems.push({ ...change, reason: 'A socket can only have one requested plug per batch.' })
      continue
    }
    seen.add(key)
    const artifact = row?.definition?.inventory?.bucketTypeHash === artifactBucket
    if (!row?.definition || (!artifact && ![2, 3, 16].includes(row.definition.itemType ?? 0))) {
      problems.push({ ...change, name, reason: 'Choose weapon, armor, artifact or subclass gear on the selected character.' })
      continue
    }
    if (row.definition.classType !== undefined && row.definition.classType < 3 && row.definition.classType !== target.classType) {
      problems.push({ ...change, name, reason: 'This item is for a different class.' })
      continue
    }
    if (!socket || socket.isVisible === false) {
      problems.push({ ...change, name, reason: 'This socket is unavailable. Equip any prerequisite aspects first and inspect it again.' })
      continue
    }
    const options = await socketChoices(client, row.definition, row.item, profile, characterId, change.socketIndex)
    const choice = options.find(({ plugHash }) => plugHash === change.plugHash)
    if (!choice) {
      const alternatives = options
        .filter((o) => o.canInsert === true && o.source !== 'installed')
        .slice(0, 4)
        .map((o) => ({ plugHash: o.plugHash, source: o.source }))
      problems.push({
        ...change,
        name,
        alternatives,
        reason: 'Bungie did not list this option on the owned item or its socket. Check the roll, unlock, and socket index.',
      })
      continue
    }
    // A recent queue entry can leave a stale duplicate flag in a shared
    // unlock set even after its old plug is no longer installed.
    if (
      choice.canInsert === false &&
      choice.failureIndexes?.length === 1 &&
      choice.failureIndexes[0] === 1 &&
      history?.[socketKey(change)]?.includes(change.plugHash) &&
      !row.item.sockets?.data?.sockets.some((s) => s.plugHash === change.plugHash)
    ) {
      lagging = `Rechecking availability of a previous selection on ${name ?? change.itemId}, socket ${change.socketIndex}.`
      continue
    }
    if (row.definition.itemType === 16) {
      const plug = catalogPlug(change.plugHash)
      const label = plug?.name ?? `Subclass option ${change.plugHash}`
      const fragment = plug?.category.endsWith('.fragments') && !label.startsWith('Empty ')
      const sockets = row.item.sockets?.data?.sockets ?? []
      if (socket.isEnabled === false || (fragment && socket.isEnabled !== true)) {
        let alternative
        for (const [index, s] of sockets.entries()) {
          if (
            s.isEnabled !== true ||
            !s.isVisible ||
            !s.plugHash ||
            !catalogPlug(s.plugHash)?.name.startsWith('Empty ') ||
            changes.some((c) => c.itemId === change.itemId && c.socketIndex === index)
          )
            continue
          const choices = await socketChoices(client, row.definition, row.item, profile, characterId, index, false)
          if (
            choices.some(
              (c) => c.plugHash === change.plugHash && c.canInsert === true && !c.failureIndexes?.length && c.source !== 'definition',
            )
          ) {
            alternative = { ...change, socketIndex: index }
            break
          }
        }
        problems.push({
          ...change,
          name,
          alternative,
          reason: `${label} needs an enabled socket.${
            alternative
              ? ` Preview empty socket ${alternative.socketIndex} instead.`
              : ' Check the equipped aspects and available fragment slots.'
          }`,
        })
        continue
      }
      if (
        fragment &&
        (sockets.some((s, index) => index !== change.socketIndex && s.isEnabled && s.plugHash === change.plugHash) ||
          changes.some((c) => c.itemId === change.itemId && c.socketIndex !== change.socketIndex && c.plugHash === change.plugHash))
      ) {
        problems.push({ ...change, name, reason: `${label} already occupies another socket or was requested twice.` })
        continue
      }
      if (!choice.canInsert || choice.failureIndexes?.length || choice.source === 'definition') {
        problems.push({
          ...change,
          name,
          failureIndexes: choice.failureIndexes,
          reason: `${label} is locked or unverified in this socket.`,
        })
        continue
      }
    }
    if (artifact) {
      const plug = await client.definition(itemDefinition, change.plugHash)
      const equipped = profile.characterEquipment?.data?.[characterId]?.items.some(
        (i) => i.bucketHash === artifactBucket && i.itemInstanceId === change.itemId,
      )
      if (
        (!equipped && !plannedItems.includes(change.itemId)) ||
        row.item.item?.data?.itemInstanceId !== change.itemId ||
        socket.isEnabled !== true ||
        plug?.plug?.plugCategoryIdentifier !== 'artifact_perks' ||
        choice.source === 'definition' ||
        choice.canInsert !== true ||
        choice.failureIndexes?.length
      ) {
        problems.push({ ...change, name, reason: 'Use an enabled artifact socket and a perk Bungie marks as available on this character.' })
        continue
      }
      const empty = row.definition.sockets?.socketEntries?.[change.socketIndex]?.singleInitialItemHash
      if (
        empty !== change.plugHash &&
        (changes.some(
          (other) => other.itemId === change.itemId && other.socketIndex !== change.socketIndex && other.plugHash === change.plugHash,
        ) ||
          row.item.sockets?.data?.sockets.some((s, i) => s.plugHash === change.plugHash && i !== change.socketIndex))
      ) {
        problems.push({ ...change, name, reason: 'That artifact perk already occupies another socket. Clear it before moving it.' })
        continue
      }
    }
    const style = cosmetic(change.plugHash)
    if (
      row.definition.itemType === 2 &&
      style &&
      socket.plugHash !== change.plugHash &&
      (socket.isEnabled === false ||
        choice.source === 'definition' ||
        choice.canInsert !== true ||
        choice.failureIndexes?.length ||
        style.kind !== cosmetic(socket.plugHash ?? 0)?.kind)
    ) {
      problems.push({ ...change, name, reason: 'This armor cosmetic is locked, incompatible or unverified. Preview the outfit again.' })
      continue
    }
    const before = armorMod(socket.plugHash),
      after = armorMod(change.plugHash)
    const mod =
      row.definition.itemType === 2 && after && before
        ? { from: before.name, to: after.name, cost: after.cost, delta: after.cost - before.cost }
        : undefined
    if (
      mod &&
      socket.plugHash !== change.plugHash &&
      (choice.source === 'definition' || choice.canInsert !== true || choice.failureIndexes?.length || socket.isEnabled === false)
    ) {
      problems.push({ ...change, name, reason: 'The armor mod is not currently insertable on this item.' })
      continue
    }
    plan.push({
      ...change,
      name,
      mod,
      previousPlug: socket.plugHash ?? null,
      canInsert: choice.canInsert,
      failureIndexes: choice.failureIndexes,
      alreadyInstalled: socket.plugHash === change.plugHash,
    })
  }
  const armor = []
  for (const [itemId, row] of loaded) {
    const requested = changes.filter(
      (c) => c.itemId === itemId && armorMod(c.plugHash) && row.item.sockets?.data?.sockets[c.socketIndex]?.plugHash !== c.plugHash,
    )
    if (requested.length && row.definition?.itemType === 2 && !deferred.has(itemId)) {
      const report = await assessPiece(
        client,
        membership,
        characterId,
        profile,
        itemId,
        row.item,
        row.definition,
        requested,
        plannedItems,
        !journal,
      )
      armor.push(report)
      if (report.issues.includes('unverified_cost'))
        problems.push({ itemId, reason: 'Cannot verify the armor mod energy budget. Inspect the item before applying.' })
    }
    const mods = plan.filter((p) => p.itemId === itemId && p.mod && !p.alreadyInstalled)
    if (!mods.length) continue
    const energy = row.item.instance?.data?.energy ?? profile.itemComponents?.instances?.data?.[itemId]?.energy
    const delta = mods.reduce((sum, p) => sum + p.mod!.delta, 0)
    if (
      !energy ||
      !Number.isFinite(energy.energyUsed) ||
      !energy.energyCapacity ||
      energy.energyUsed + delta > energy.energyCapacity ||
      energy.energyUsed + delta < 0
    ) {
      problems.push({ itemId, reason: 'Cannot fit these armor mods within the reported energy budget.', energy, delta })
    }
  }
  // Free energy before spending it. Preserve the order of prerequisite subclass plugs.
  plan.sort((a, b) => (a.mod?.delta ?? 0) - (b.mod?.delta ?? 0))
  return { ready: problems.length === 0, plan, problems, pending, armor, lagging }
}

export async function setBuildSockets(
  client: BungieClient,
  membership: Membership,
  characterId: string,
  changes: SocketChange[],
  preview: boolean,
  journal?: Journal,
  expected?: Record<string, number>,
) {
  const profile = await client.profile<GearProfile>(membership, [
    ...inventoryComponents,
    Component.ProfileCurrencies,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
  ])
  const prepared = await planBuildSockets(client, membership, characterId, changes, profile, [], journal)
  if (prepared.pending.length) return { complete: false, pending: prepared.pending, installed: [], retryAfterMs: RETRY_AFTER_MS }
  if (preview || !prepared.ready) return { preview, ...prepared, ...(!prepared.ready && { complete: false }) }
  if (expected) {
    const equipped = new Set(profile.characterEquipment?.data?.[characterId]?.items.map((i) => i.itemInstanceId))
    if (prepared.plan.some((p) => !equipped.has(p.itemId) || expected[`${p.itemId}:${p.socketIndex}`] !== p.previousPlug))
      throw Error('Equipped armor or cosmetics changed. Preview the outfit again.')
  }
  if (journal) journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map((p) => [socketKey(p), p.previousPlug]))
  const result = await writeBuildSockets(client, membership, characterId, prepared.plan, Infinity, Infinity, journal)
  if (journal && result.complete) {
    const check = await planBuildSockets(client, membership, characterId, changes, profile, [], journal)
    journal.data.completed = check.ready && !check.pending.length && check.plan.every((p) => p.alreadyInstalled)
    await journal.persist()
    if (!journal.data.completed) return { ...result, complete: false, pending: check.pending, retryAfterMs: RETRY_AFTER_MS }
  }
  return result
}

export async function writeBuildSockets(
  client: BungieClient,
  membership: Membership,
  characterId: string,
  plan: Awaited<ReturnType<typeof planBuildSockets>>['plan'],
  maxWrites = Infinity,
  deadline = Infinity,
  journal?: Journal,
) {
  // Avoid stranding the last mod of every item at a work-slice boundary.
  // The input already releases energy before spending it on each item.
  const pending = plan.filter((change) => !change.alreadyInstalled)
  if (journal) {
    const order = new Map([...new Set(pending.map((c) => c.itemId))].map((id, i) => [id, i]))
    pending.sort((a, b) => order.get(a.itemId)! - order.get(b.itemId)!)
  }
  const installed: typeof pending = []
  const deferred = new Set<string>()
  let nextWriteAt = 0
  // Bungie can return the updated item with the insert. Trust only the latest
  // matching instance in this slice and never substitute it for final verification.
  const returned = new Map<string, ItemDetails>()
  const insert = (change: SocketChange) =>
    dispatch<{ item?: ItemDetails }>(client, journal, socketKey(change), {
      path: actions.insertPlug,
      body: {
        characterId,
        membershipType: membership.membershipType,
        itemId: change.itemId,
        plug: { socketArrayType: 0, socketIndex: change.socketIndex, plugItemHash: change.plugHash },
      },
    })
  for (const change of pending.slice(0, maxWrites)) {
    if (Date.now() >= deadline || nextWriteAt >= deadline) break
    if (deferred.has(change.itemId)) continue
    try {
      const wait = nextWriteAt - Date.now()
      if (wait > 0) await delay(wait)
      // Wait for an energy-releasing swap to become visible before a
      // dependent increase. Unrelated pieces may continue in this slice.
      if (change.mod && change.mod.delta > 0) {
        const freed = installed.filter((p) => p.itemId === change.itemId && p.mod && p.mod.delta < 0)
        if (freed.length) {
          const item = returned.get(change.itemId)
          const ready = item?.reusablePlugs?.data?.plugs[change.socketIndex]?.some(
            (p) => p.plugItemHash === change.plugHash && p.canInsert === true && !p.insertFailIndexes?.length,
          )
          const confirmed = item?.sockets?.data?.sockets
          const live =
            item &&
            ready &&
            confirmed &&
            confirmed[change.socketIndex]?.plugHash === change.previousPlug &&
            freed.every((p) => confirmed[p.socketIndex]?.plugHash === p.plugHash)
              ? item
              : await client.item<ItemDetails>(membership, change.itemId, [Component.ItemSockets, Component.ItemReusablePlugs])
          const sockets = live.sockets?.data?.sockets
          if (freed.some((p) => sockets?.[p.socketIndex]?.plugHash !== p.plugHash)) {
            deferred.add(change.itemId)
            continue
          }
          const current = sockets?.[change.socketIndex]
          const choice = live.reusablePlugs?.data?.plugs[change.socketIndex]?.find((c) => c.plugItemHash === change.plugHash)
          if (
            current?.plugHash !== change.previousPlug ||
            current?.isEnabled === false ||
            choice?.canInsert === false ||
            choice?.insertFailIndexes?.length
          )
            throw new Error('Mod eligibility changed after freeing energy. Inspect the piece before continuing.')
        }
      }
      nextWriteAt = Date.now() + WRITE_SPACING_MS
      let response
      try {
        response = await insert(change)
      } catch (error) {
        // This rejection means Bungie did not run the write. A timeout can have an unknown outcome.
        if (!(error instanceof BungieThrottle) || error.retryAfterMs > RETRY_AFTER_MS || Date.now() + error.retryAfterMs >= deadline)
          throw error
        await delay(error.retryAfterMs)
        nextWriteAt = Date.now() + WRITE_SPACING_MS
        response = await insert(change)
      }
      const updated = response?.item
      if (
        updated?.item?.data?.itemInstanceId === change.itemId &&
        updated.sockets?.data?.sockets[change.socketIndex]?.plugHash === change.plugHash
      )
        returned.set(change.itemId, updated)
      else returned.delete(change.itemId)
      installed.push(change)
    } catch (error) {
      return {
        complete: false,
        installed,
        failed: {
          ...change,
          plugName: catalogPlug(change.plugHash)?.name ?? cosmetic(change.plugHash)?.name,
          code: error instanceof BungieRejection ? error.code : undefined,
          error: message(error),
        },
        recheckSockets: true,
      }
    }
  }
  const remaining = pending.length - installed.length
  return {
    complete: remaining === 0,
    installed,
    remaining,
    waitingForEnergy: deferred.size,
    alreadyInstalled: plan.filter((change) => change.alreadyInstalled),
  }
}
