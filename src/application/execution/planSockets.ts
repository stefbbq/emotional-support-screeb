// Works out which socket changes a build still needs and whether each can be made.
import { Component } from '../../domain/components.ts'
import { ItemType } from '../../domain/enums.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, type ItemDetails, itemDefinition, postmasterBucket, requireCharacter } from '../../domain/inventory/inventory.ts'
import { assessPiece } from '../planning/armorAdvice.ts'
import { armorMod } from '../planning/armor.ts'
import type { SocketChange } from '../planning/sockets.ts'
import type { Journal } from './operations.ts'
import { checkChange, socketKey } from './socketChecks.ts'

// A single post-equip profile can contain every input for a piece. Use it
// only when the exact instance, old plugs, previous writes and eligibility
// agree. Otherwise leave the ordinary item lookup and conflict checks intact.
const equippedDetails = (
  profile: GearProfile,
  characterId: string,
  id: string,
  changes: SocketChange[],
  journal?: Journal,
): ItemDetails | undefined => {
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

export const planBuildSockets = async (
  client: BungieClient,
  membership: Membership,
  characterId: string,
  changes: SocketChange[],
  profile: GearProfile,
  plannedItems: string[] = [],
  journal?: Journal,
) => {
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
    const key = `${change.itemId}:${change.socketIndex}`

    if (seen.has(key)) {
      problems.push({ ...change, reason: 'A socket can only have one requested plug per batch.' })
      continue
    }

    seen.add(key)

    const verdict = await checkChange(
      { client, profile, characterId, changes, plannedItems, operation: journal?.data, target, loaded },
      change,
    )

    if (verdict.kind === 'problem') problems.push(verdict.problem)
    else if (verdict.kind === 'lagging') lagging = verdict.lagging
    else plan.push(verdict.entry)
  }

  const armor = []

  for (const [itemId, row] of loaded) {
    const requested = changes.filter(
      (c) => c.itemId === itemId && armorMod(c.plugHash) && row.item.sockets?.data?.sockets[c.socketIndex]?.plugHash !== c.plugHash,
    )

    if (requested.length && row.definition?.itemType === ItemType.Armor && !deferred.has(itemId)) {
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
