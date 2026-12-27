// Searches and assessments of owned gear: inventory, rolls, comparisons and armor.
import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { ARMOR_SLOTS } from '../../domain/inventory/inventory.ts'
import { ClassType } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import { handler } from './catalog.ts'
import type { ToolContext } from './tools.ts'
import type { BungieClient } from '../../domain/game.ts'
import { findBuildGear } from '../../application/planning/buildGear.ts'
import {
  type GearProfile,
  type ItemDetails,
  inventoryComponents,
  itemDefinition,
  requireCharacter,
} from '../../domain/inventory/inventory.ts'
import { recentLoot } from '../../application/loot/loot.ts'
import { inspectItem } from '../../application/planning/sockets.ts'
import { type Query, searchInventory } from '../../application/planning/search.ts'
import { preferences } from './design.ts'
import { armorGoals, characterId, filters, id, membershipId, page, socketIndex, statTargets, textFilter } from './schemas.ts'
import { compareBuilds } from '../../application/planning/compare.ts'
import { auditLoadouts, evaluateLoot } from '../../application/planning/assessment.ts'
import { optimizeArmor } from '../../application/planning/optimizer.ts'
import { toolResult } from './result.ts'

const ownedFilters = {
  ...filters,
  perk: textFilter.describe('Match an active or selectable perk on each owned or ready weapon copy.'),
  locked: z.boolean().optional(),
  inLoadout: z.boolean().optional(),
  duplicatesOnly: z.boolean().optional(),
  wishlistOnly: z.boolean().optional(),
  minStats: statTargets.optional(),
}

const searchComponents = (q: Query, ready = false) => [
  ...inventoryComponents,
  ...(q.inLoadout != null ? [Component.CharacterLoadouts] : []),
  Component.ItemInstances,
  ...(ready || q.minStats ? [Component.ItemStats] : []),
  ...(q.perk || q.wishlistOnly ? [Component.ItemSockets, Component.ItemReusablePlugs] : []),
]

export const registerInventory = (client: BungieClient, state: ToolContext, browse: BungieClient) => {
  const searchInventoryHandler = handler(
    {
      membershipId,
      characterId: characterId.optional(),
      ...ownedFilters,
      limit: z.number().int().min(1).max(limits.search.max).default(limits.search.default),
      cursor: z.string().max(limits.cursor).optional(),
    },
    (args) =>
      toolResult(async () => {
        const member = await browse.membership(args.membershipId)

        const profile = await browse.profile<GearProfile>(member, searchComponents(args))

        return searchInventory(browse, profile, args, member.membershipId)
      }),
  )

  const getBuildInventory = handler(
    {
      membershipId,
      characterId,
      ...ownedFilters,
      location: z.enum(['equipped', 'inventory', 'vault']).optional(),
      offset: page.offset,
      limit: z.number().int().min(1).max(limits.buildGear.max).default(limits.buildGear.default),
    },
    (args) =>
      toolResult(async () => {
        const membership = await browse.membership(args.membershipId)

        const profile = await browse.profile<GearProfile>(membership, searchComponents(args, true))

        return findBuildGear(browse, profile, args)
      }),
  )

  const compareBuildsHandler = handler(
    {
      membershipId,
      characterId,
      subclass: textFilter.describe('Element or subclass name. Defaults to equipped.'),
      goal: z.string().trim().min(1).max(limits.goal).default('balanced'),
      activity: textFilter,
      retain: z.array(id).max(limits.retainedItems).optional(),
      statGoals: z
        .object(armorGoals)
        .strict()
        .optional()
        .describe('Optional whole-set stat targets. Preserves non-stat mods and plans verified stat mod changes.'),
      equippedOnly: z.boolean().default(false),
      artifactMods: z.boolean().default(true),
      armorMods: z.boolean().default(true),
      excludeSaved: z.boolean().default(false),
      avoidExotics: z.array(z.string().max(limits.text)).max(limits.avoidedExotics).optional(),
      preferences: preferences.optional(),
      limit: z.number().int().min(1).max(limits.comparisons.max).default(limits.comparisons.default),
    },
    (args) =>
      toolResult(async () => {
        const avoid = args.preferences?.avoid ?? (await state.readPreferences())?.avoid

        return compareBuilds(browse, await browse.membership(args.membershipId), { ...args, avoid })
      }),
  )

  const inspectBuildItem = handler(
    {
      membershipId,
      characterId: characterId.optional(),
      itemId: id,
      socketIndex: socketIndex.optional(),
      offset: page.offset,
      limit: z.number().int().min(1).max(limits.inspection.max).default(limits.inspection.default),
    },
    (args) =>
      toolResult(async () => {
        const membership = await client.membership(args.membershipId)

        const [item, profile] = await Promise.all([
          client.item<ItemDetails>(membership, args.itemId, [
            Component.ItemInstances,
            Component.ItemStats,
            Component.ItemSockets,
            Component.ItemCommonData,
            Component.ItemReusablePlugs,
          ]),
          client.profile<GearProfile>(membership, [Component.Characters, Component.ItemSockets]),
        ])

        const base = item.item?.data

        if (!base) throw new Error('Bungie did not return this item instance.')
        const definition = await client.definition(itemDefinition, base.itemHash)

        if (!definition) throw new Error('Bungie did not return the item definition.')

        const target =
          args.characterId ??
          item.characterId ??
          Object.values(profile.characters?.data ?? {}).find(
            (character) =>
              definition.classType === undefined ||
              definition.classType === ClassType.Unknown ||
              definition.classType === character.classType,
          )?.characterId

        if (!target) throw new Error('Choose a character to check its unlocked socket options.')
        requireCharacter(profile, target)
        return inspectItem(client, definition, item, profile, target, args)
      }),
  )

  const getRecentLoot = handler(
    {
      membershipId,
      offset: page.offset,
      limit: page.limit,
      refresh: z
        .boolean()
        .optional()
        .describe('Defaults to true on the first page. Saves a Screeb-only inventory checkpoint for this player.'),
    },
    (args) =>
      toolResult(async () => {
        const membership = await client.membership(args.membershipId)

        return recentLoot(client, state, membership, { ...args, refresh: args.refresh ?? args.offset === 0 })
      }),
  )

  const optimizeArmorHandler = handler(
    {
      membershipId,
      characterId,
      ...armorGoals,
      exotic: textFilter,
      retain: z.array(id).max(ARMOR_SLOTS).optional(),
      armorMods: z.boolean().default(true),
    },
    (args) => toolResult(async () => optimizeArmor(browse, await client.membership(args.membershipId), args)),
  )

  const evaluateLootHandler = handler(
    { membershipId, itemId: id.optional(), name: textFilter, mode: z.enum(['pve', 'pvp']).optional(), ...page },
    (args) => toolResult(async () => evaluateLoot(browse, await client.membership(args.membershipId), args)),
  )

  const auditLoadoutsHandler = handler({ membershipId, characterId }, (args) =>
    toolResult(async () => auditLoadouts(browse, await client.membership(args.membershipId), args.characterId)),
  )

  return {
    searchInventory: searchInventoryHandler,
    getBuildInventory,
    compareBuilds: compareBuildsHandler,
    inspectBuildItem,
    getRecentLoot,
    optimizeArmor: optimizeArmorHandler,
    evaluateLoot: evaluateLootHandler,
    auditLoadouts: auditLoadoutsHandler,
  }
}
