import { MAX_MOD_SLOTS } from '../../domain/builds/mods.ts'
import { Component } from '../../domain/components.ts'
import { energyReport } from './energy.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, type ItemDetails, itemDefinition } from '../../domain/inventory/inventory.ts'
import { socketChoices } from './sockets.ts'
import type { Candidate } from './search.ts'
import { type Change, type Slot, armorMod, optimizeMods } from '../../domain/builds/mods.ts'

export * from '../../domain/builds/mods.ts'

export const armorPlanner = (client: BungieClient, membership: Membership, profile: GearProfile, characterId: string) => {
  const cache = new Map<string, Promise<Slot[]>>()
  const restrictions = new Map<string, number>()

  const load = async (r: Candidate) => {
    const id = r.itemId!

    const [def, instance] = await Promise.all([
      client.definition(itemDefinition, r.itemHash),
      client.item<ItemDetails>(membership, id, [
        Component.ItemInstances,
        Component.ItemSockets,
        Component.ItemCommonData,
        Component.ItemReusablePlugs,
      ]),
    ])

    if (!def || instance.item?.data?.itemHash !== r.itemHash) return []
    const slots: Slot[] = []

    for (const [index, s] of (instance.sockets?.data?.sockets ?? []).entries()) {
      const current = armorMod(s.plugHash)

      if (!current || s.isEnabled === false || s.isVisible === false) continue
      const options = await socketChoices(client, def, instance, profile, characterId, index, false)

      for (const o of options)
        if (armorMod(o.plugHash) && (o.canInsert === false || o.failureIndexes?.length))
          restrictions.set(id, (restrictions.get(id) ?? 0) + 1)

      const choices = options.flatMap((o) => {
        const mod = armorMod(o.plugHash)

        return mod && o.canInsert === true && !o.failureIndexes?.length && (o.source === 'item' || o.source === 'unlocks') ? [mod] : []
      })

      if (choices.length) slots.push({ index, current, choices })
    }

    return slots
  }

  return async (r: Candidate, priority: string[]) => {
    const id = r.itemId!
    const sockets = profile.itemComponents?.sockets?.data?.[id]?.sockets
    const base = { slot: r.slot, itemId: id, energy: energyReport(r.energy, sockets, []) }

    if (!r.energy || !Number.isFinite(r.energy.energyUsed) || !r.energy.energyCapacity)
      return { ...base, changes: [], skipped: 'No energy budget reported.' }
    if (!cache.has(id))
      cache.set(
        id,
        load(r).catch(() => []),
      )
    const slots = await cache.get(id)!

    if (!slots.length || slots.length > MAX_MOD_SLOTS) return { ...base, changes: [], skipped: 'No verified standard mod choices.' }
    const changes = optimizeMods(id, slots, r.energy, priority)
    const desired = optimizeMods(id, slots, { ...r.energy, energyCapacity: Number.MAX_SAFE_INTEGER }, priority)

    const assess = (mods: Change[]) =>
      energyReport(
        r.energy,
        sockets,
        mods.map((m) => ({ cost: armorMod(m.plugHash)!.cost, delta: m.delta })),
      )

    const preferred = assess(desired)

    return {
      ...base,
      changes,
      energy: assess(changes),
      restrictedChoices: restrictions.get(id),
      preferredIfMoreEnergy: preferred.shortBy ? { ...preferred, mods: desired.map((m) => m.to) } : undefined,
      used: r.energy.energyUsed,
      capacity: r.energy.energyCapacity,
      after: r.energy.energyUsed + changes.reduce((sum, c) => sum + c.delta, 0),
    }
  }
}
