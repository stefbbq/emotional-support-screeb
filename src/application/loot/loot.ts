import { Component } from '../../domain/components.ts'
import { describeOwned } from '../planning/buildGear.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, inventoryComponents, listOwned } from '../../domain/inventory/inventory.ts'
import { type LootState, checkpoint } from '../../domain/loot/history.ts'

export type { LootState } from '../../domain/loot/history.ts'

export type LootStore = {
  serialize<T>(run: () => Promise<T>): Promise<T>
  getLoot(key: string): Promise<LootState | undefined>
  storeLoot(key: string, value: LootState): Promise<void>
}

export const recentLoot = async (
  client: BungieClient,
  state: LootStore,
  membership: Membership,
  args: { offset: number; limit: number; refresh: boolean },
) => {
  const key = `loot:${membership.membershipType}:${membership.membershipId}`

  const scanned = await state.serialize(async () => {
    const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, Component.ItemInstances, Component.ItemStats])
    const owned = listOwned(profile)
    const now = Date.now()
    const old = await state.getLoot(key)
    const { next, ...history } = checkpoint(owned, old, now, args.refresh)

    if (next) await state.storeLoot(key, next)
    return { profile, owned, ...history }
  })

  const items = [...scanned.owned.values()]
    .filter((item) => item.location === 'postmaster' || scanned.firstSeen[item.itemInstanceId])
    .sort((a, b) => (scanned.firstSeen[b.itemInstanceId] ?? 0) - (scanned.firstSeen[a.itemInstanceId] ?? 0))

  const page = items.slice(args.offset, args.offset + args.limit)

  return {
    baselineCreated: scanned.baselineCreated,
    checkedAt: scanned.checkedAt,
    previousCheck: scanned.previousCheck,
    newCount: scanned.newCount,
    items: await Promise.all(
      page.map(async (item) => ({
        ...(await describeOwned(client, scanned.profile, item)),
        firstSeenAt: scanned.firstSeen[item.itemInstanceId] ? new Date(scanned.firstSeen[item.itemInstanceId]).toISOString() : null,
        sameDefinitionCopies: [...scanned.owned.values()].filter(
          (other) => other.itemHash === item.itemHash && other.itemInstanceId !== item.itemInstanceId,
        ).length,
      })),
    ),
    nextOffset: args.offset + args.limit < items.length ? args.offset + args.limit : null,
    source: 'Postmaster and first observed since prior Screeb inventory checks. Bungie does not report when these items dropped.',
  }
}
