import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { MAX_BUILD_ITEMS, MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { ARMOR_SLOTS } from '../../domain/inventory/inventory.ts'
import { MAX_STAT, stats } from '../../domain/inventory/stats.ts'

const MAX_HASH = 0xffffffff
const stat = z.number().int().min(0).max(MAX_STAT)

export const id = z
  .string()
  .regex(/^\d{1,20}$/)
  .describe('A Destiny ID as a decimal string')
export const membershipId = id.optional().describe('Destiny membership ID. Defaults to the Cross Save primary.')
export const characterId = id.describe('Destiny character ID on this membership')
export const slotNumber = z.number().int().min(1).max(limits.slot).describe('One-based in-game loadout slot')
export const page = {
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(limits.page.max).default(limits.page.default),
}
export const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
export const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
export const slotName = z.enum(['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item', 'subclass', 'artifact'])
export const hash = z.number().int().min(1).max(MAX_HASH)
export const textFilter = z.string().trim().min(1).max(limits.text).optional()
export const statTargets = z
  .object({
    Health: stat,
    Grenade: stat,
    Melee: stat,
    Class: stat,
    Super: stat,
    Weapons: stat,
  })
  .partial()
  .strict()
export const armorGoals = {
  minimum: statTargets.optional(),
  prioritize: z.array(z.enum(stats)).max(stats.length).optional(),
  exclude: z.array(id).max(limits.excludedItems).optional(),
  setName: textFilter,
  minPieces: z.number().int().min(1).max(ARMOR_SLOTS).optional(),
}
export const journalPage = {
  membershipId,
  characterId: characterId.optional(),
  className: z.enum(['Warlock', 'Hunter', 'Titan']).optional(),
  ...page,
}
export const appearance = z
  .object({
    preserve: z
      .boolean()
      .optional()
      .describe('Overwrites always restyle all three fields. Manual customization preserves unspecified fields.'),
    name: textFilter,
    color: textFilter,
    icon: textFilter,
  })
  .describe('Bungie preset labels or decimal hashes as strings. For example name Void, color Purple, icon Void.')
export const filters = {
  kind: z.enum(['weapon', 'armor', 'subclass', 'artifact']).optional(),
  slot: slotName.optional(),
  name: textFilter,
  element: textFilter.describe('Damage element such as Void'),
  rarity: textFilter.describe('For example Exotic'),
  ammo: textFilter.describe('Primary, Special or Heavy'),
  type: textFilter.describe('Item type such as Sword'),
  location: z.enum(['equipped', 'inventory', 'vault', 'postmaster']).optional(),
  minPower: z.number().int().min(1).max(limits.power).optional(),
  itemHashes: z.array(hash).min(1).max(limits.itemHashes).optional(),
}
export const socketIndex = z.number().int().min(0).max(limits.socketIndex)
export const socketChange = z.object({ itemId: id, socketIndex, plugHash: hash })
export const expectedBuild = z.object({
  itemIds: z.array(id).max(MAX_BUILD_ITEMS).optional(),
  sockets: z.array(socketChange).max(MAX_SOCKET_CHANGES).optional(),
})

export const artifactPolicy = {
  activity: textFilter,
  artifact: z
    .enum(['auto', 'keep'])
    .optional()
    .describe('Omitted artifact is optimized in preview. Use keep to leave it untouched. Glory and Trials always skip artifacts.'),
}
