import { MAX_MOD_SLOTS } from '../../domain/builds/mods.ts'
import { ClassType, ItemType, TransferStatus } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import { armorMod } from './armor.ts'
import { energyReport, upgradeQuote } from './energy.ts'
import { type GearProfile, type ItemDetails, itemDefinition, listOwned } from '../../domain/inventory/inventory.ts'
import { type SocketChange, socketChoices } from './sockets.ts'
import { armorStats } from '../../domain/inventory/stats.ts'
import type { BungieClient, Definition, Membership } from '../../domain/game.ts'
import { catalogDefinition, catalogName } from '../../domain/inventory/catalog.ts'
import { setIndex } from '../../domain/progression/indexes.ts'

const MAX_ALTERNATIVE_PIECES = 4

const sets = Object.values(setIndex)

type Mod = NonNullable<ReturnType<typeof armorMod>>

// Fit each requested mod into a distinct verified socket, keeping all other mods in the budget.
const fit = async (
  client: BungieClient,
  characterId: string,
  profile: GearProfile,
  item: ItemDetails,
  def: Definition,
  mods: Mod[],
  energy = item.instance?.data?.energy,
) => {
  if (!energy || !mods.length || mods.length > MAX_MOD_SLOTS) return
  const sockets = item.sockets?.data?.sockets ?? []

  const choices = await Promise.all(
    sockets.map(async (socket, i) => {
      const old = armorMod(socket.plugHash)

      if (!old || socket.isEnabled === false || socket.isVisible === false) return
      const options = await socketChoices(client, def, item, profile, characterId, i, false)

      return { old, i, hashes: new Set(options.filter((o) => o.canInsert && !o.failureIndexes?.length).map((o) => o.plugHash)) }
    }),
  )

  const picked = new Map<number, { socketIndex: number; plugHash: number; replaces: string; delta: number }>()

  const place = (n: number, used: number): boolean => {
    if (n === mods.length) return used >= 0 && used <= energy!.energyCapacity
    const mod = mods[n]

    for (const c of choices) {
      if (!c || picked.has(c.i) || c.old.group !== mod.group || !c.hashes.has(mod.hash)) continue
      const delta = mod.cost - c.old.cost

      picked.set(c.i, { socketIndex: c.i, plugHash: mod.hash, replaces: c.old.name, delta })
      if (place(n + 1, used + delta)) return true
      picked.delete(c.i)
    }

    return false
  }

  if (place(0, energy.energyUsed)) return [...picked.values()].sort((a, b) => a.delta - b.delta)
}

export const assessPiece = async (
  client: BungieClient,
  member: Membership,
  characterId: string,
  profile: GearProfile,
  itemId: string,
  item: ItemDetails,
  def: Definition,
  requested: SocketChange[],
  planned: string[],
  explain: boolean,
) => {
  const sockets = item.sockets?.data?.sockets ?? []
  const energy = item.instance?.data?.energy ?? profile.itemComponents?.instances?.data?.[itemId]?.energy

  const changes = requested.flatMap((s) => {
    const old = armorMod(sockets[s.socketIndex]?.plugHash),
      mod = armorMod(s.plugHash)

    return mod && old ? [{ ...s, mod, cost: mod.cost, delta: mod.cost - old.cost }] : []
  })

  const report = energyReport(energy, sockets, changes)
  const issues = []
  const restrictions: { socketIndex: number; plugHash: number; reason: string }[] = []

  if (report.shortBy) issues.push('insufficient_energy')
  if (report.shortBy === undefined || changes.length !== requested.length) issues.push('unverified_cost')

  for (const s of requested) {
    const socket = sockets[s.socketIndex]

    if (!socket || socket.isVisible === false) issues.push('missing_socket')
    else if (socket.isEnabled === false) issues.push('disabled_socket')
    else {
      const opt = (await socketChoices(client, def, item, profile, characterId, s.socketIndex, false)).find(
        (c) => c.plugHash === s.plugHash,
      )

      if (!opt || opt.source === 'definition') issues.push('unverified_choice')
      else if (!opt.canInsert || opt.failureIndexes?.length) {
        const rules =
          explain && opt.failureIndexes?.length ? (await client.definition(itemDefinition, s.plugHash))?.plug?.insertionRules : undefined

        const reasons = opt.failureIndexes?.flatMap((i) => rules?.[i]?.failureMessage || []) ?? []

        for (const reason of reasons) restrictions.push({ socketIndex: s.socketIndex, plugHash: s.plugHash, reason })
        issues.push(reasons.some((r) => /unlock|requires guardian rank/i.test(r)) ? 'locked' : 'insertion_restricted')
      }
    }
  }

  if (new Set(requested.map((c) => c.socketIndex)).size < requested.length) issues.push('conflicting_choices')

  const base = {
    itemId,
    name: def.displayProperties?.name,
    ...report,
    legacyAdvice:
      report.generation === 'Armor 2.0' ? 'Legacy armor. Compare a newer owned piece before spending materials on this one.' : undefined,
    restrictions,
    issues: [...new Set(issues)],
  }

  if (!explain || !issues.length || !requested.length) return base

  const alternatives = []
  const mods = changes.map((c) => c.mod)

  if (changes.length === requested.length) {
    const placement = await fit(client, characterId, profile, item, def, mods, energy)

    if (placement) alternatives.push({ type: 'rearrange', itemId, placement })

    for (const [i, socket] of sockets.entries()) {
      const mod = changes.find((c) => c.socketIndex === i)?.mod ?? armorMod(socket.plugHash)

      if (!mod || mod.group !== 'general' || socket.isEnabled === false || socket.isVisible === false) continue
      const choices = await socketChoices(client, def, item, profile, characterId, i, false)

      const minor = choices
        .filter((c) => c.canInsert && !c.failureIndexes?.length)
        .map((c) => armorMod(c.plugHash))
        .find((m) => m && m.name === `Minor ${mod.name}` && m.cost < mod.cost)

      if (minor && report.shortBy && mod.cost - minor.cost >= report.shortBy && !issues.some((issue) => issue !== 'insufficient_energy')) {
        alternatives.push({
          type: 'cheaper_mod',
          itemId,
          socketIndex: i,
          plugHash: minor.hash,
          replace: mod.name,
          with: minor.name,
          frees: mod.cost - minor.cost,
          tradeoff: 'Five fewer stat points.',
        })
      }
    }

    const owned = listOwned(profile)
    const original = owned.get(itemId)
    const hash = original?.itemHash
    const slot = def.inventory?.bucketTypeHash
    const cls = profile.characters?.data?.[characterId]?.classType

    const candidates = [...owned.values()].filter((i) => {
      const known = catalogDefinition(i.itemHash)

      return (
        known &&
        known.itemType === ItemType.Armor &&
        known.inventory?.bucketTypeHash === slot &&
        (known.classType === cls || known.classType === ClassType.Unknown) &&
        (known.inventory?.tierTypeName !== 'Exotic'
          ? def.inventory?.tierTypeName !== 'Exotic'
          : known.displayProperties?.name === def.displayProperties?.name) &&
        !planned.includes(i.itemInstanceId) &&
        i.itemInstanceId !== itemId &&
        i.location !== 'postmaster' &&
        (i.characterId === characterId || (i.location !== 'equipped' && !((i.transferStatus ?? 0) & TransferStatus.NotTransferrable)))
      )
    })

    const capacity = (id: string) => profile.itemComponents?.instances?.data?.[id]?.energy?.energyCapacity ?? 0

    candidates.sort((a, b) => capacity(b.itemInstanceId) - capacity(a.itemInstanceId))

    for (const alt of candidates.slice(0, MAX_ALTERNATIVE_PIECES)) {
      const id = alt.itemInstanceId

      const [details, other] = await Promise.all([
        client.item<ItemDetails>(member, id, [
          Component.ItemInstances,
          Component.ItemSockets,
          Component.ItemCommonData,
          Component.ItemReusablePlugs,
        ]),
        client.definition(itemDefinition, alt.itemHash),
      ])

      if (!other || details.item?.data?.itemHash !== alt.itemHash) continue
      const placement = await fit(client, characterId, profile, details, other, mods)

      if (!placement) continue

      const lost = sets.flatMap(([name, hashes, bonuses]) => {
        if (!hash || !hashes.includes(hash) || hashes.includes(alt.itemHash)) return []
        const count = planned.filter((k) => hashes.includes(owned.get(k)?.itemHash ?? 0)).length

        return bonuses.filter(([need]) => need === count).map(([, bonus]) => ({ name, bonus }))
      })

      alternatives.push({
        type: 'owned_piece',
        itemId: id,
        name: catalogName(alt.itemHash),
        location: alt.location,
        placement,
        lostSetBonuses: lost,
        beforeStats: armorStats(profile, itemId),
        candidateStatsBeforeChanges: armorStats(profile, id),
      })
      break
    }
  }

  const upgrade = issues.every((i) => i === 'insufficient_energy') ? await upgradeQuote(client, profile, def, report) : undefined

  return { ...base, alternatives, upgrade, requiresNewPreview: true }
}
