import type { SocketChange } from './sockets.ts'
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

      if (choices.length || current.name.startsWith('Empty ')) slots.push({ index, current, choices })
    }

    return slots
  }

  return async (r: Candidate, priority: string[], fixed: SocketChange[] = [], eligible?: (hash: number, index: number) => boolean) => {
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
    const pins = fixed.filter((c) => c.itemId === id)
    const slots = (await cache.get(id)!).filter((s) => !pins.some((p) => p.socketIndex === s.index))

    const allowed = eligible
      ? slots.map((s) => ({
          ...s,
          choices: s.choices.filter((m) => eligible(m.hash, s.index)),
        }))
      : slots

    const energy = { ...r.energy }

    for (const pin of pins) {
      const old = armorMod(sockets?.[pin.socketIndex]?.plugHash)
      const next = armorMod(pin.plugHash)

      if (old && next) energy.energyUsed += next.cost - old.cost
    }

    if (!slots.length || slots.length > MAX_MOD_SLOTS)
      return {
        ...base,
        changes: [],
        skipped: 'No verified standard mod choices.',
      }
    const changes = optimizeMods(id, allowed, energy, priority, eligible)
    const desired = optimizeMods(id, allowed, { ...energy, energyCapacity: Number.MAX_SAFE_INTEGER }, priority, eligible)

    const assess = (mods: Change[]) =>
      energyReport(
        energy,
        sockets,
        mods.map((m) => ({ cost: armorMod(m.plugHash)!.cost, delta: m.delta })),
      )

    const preferred = assess(desired)

    return {
      ...base,
      changes,
      empty: slots
        .filter((s) => s.current.name.startsWith('Empty ') && !changes.some((c) => c.socketIndex === s.index))
        .map((s) => s.index),
      energy: assess(changes),
      restrictedChoices: restrictions.get(id),
      preferredIfMoreEnergy: preferred.shortBy ? { ...preferred, mods: desired.map((m) => m.to) } : undefined,
      used: r.energy.energyUsed,
      capacity: r.energy.energyCapacity,
      after: energy.energyUsed + changes.reduce((sum, c) => sum + c.delta, 0),
    }
  }
}
