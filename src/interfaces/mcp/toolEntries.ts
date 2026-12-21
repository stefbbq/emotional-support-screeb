// How a published tool is described: its entry, the search terms and example arguments shown by discovery.
import { z } from 'zod'

import type { Tool } from '../../application/usage/calls.ts'
import type { Result } from './result.ts'
import { characterId, membershipId } from './schemas.ts'
import type { handlers } from './tools.ts'

const EXAMPLE_SLOT = 7
const EXAMPLE_PLUG_HASH = 200

export type Shape = z.ZodRawShape
export type Args = Record<string, unknown>

export type Handlers = ReturnType<typeof handlers>
export type Entry = {
  title: string
  description: string
  effect: 'read' | 'gear' | 'data' | 'queue'
  schema: z.ZodObject
  run: (input: Args) => Promise<Result>
}
export type Add = <S extends Shape>(
  name: Tool,
  title: string,
  description: string,
  effect: Entry['effect'],
  shape: S,
  run: (input: z.output<z.ZodObject<S>>) => Promise<Result>,
) => void

export const target = { membershipId, characterId }
export const optionalTarget = { membershipId, characterId: characterId.optional() }

// An outfit as tools accept it: the wardrobe fields without the action and approval that the tool supplies.
export const outfitShapes = (h: Handlers) => {
  const wardrobe = h.fashionLoadout.shape
  const { action: _action, approval: _approval, ...outfit } = wardrobe

  return { wardrobe, outfitInput: z.strictObject(outfit) }
}

const examples: Record<Tool, Args> = {
  screeb_discover: { intent: 'find catalyst progress' },
  guardian_inspect: { view: 'characters' },
  inventory_search: { type: 'Pulse Rifle', perk: 'Incandescent' },
  progress_guide: { focus: 'catalyst' },
  build_design: { characterId: '100', goal: 'Grandmaster survivability' },
  build_preview: { characterId: '100', builds: [{ itemIds: ['101'], slot: EXAMPLE_SLOT }] },
  operation_status: { waitSeconds: 0 },
  gear_move: { characterId: '100', itemIds: ['101'], destination: 'equipped' },
  gear_configure: { characterId: '100', changes: [{ itemId: '101', socketIndex: 1, plugHash: EXAMPLE_PLUG_HASH }] },
  loadout_save: { characterId: '100', slot: EXAMPLE_SLOT },
  loadout_equip: { characterId: '100', slot: EXAMPLE_SLOT },
  loadout_style: { characterId: '100', slot: EXAMPLE_SLOT, appearance: { name: 'Void' } },
  build_execute: { batchId: '00000000-0000-4000-8000-000000000001' },
  operation_update: { batchId: '00000000-0000-4000-8000-000000000001', action: 'pause', revision: '00000000-0000-4000-8000-000000000002' },
  preferences_update: { action: 'update', values: { explosivePve: true } },
  loot_checkpoint: {},
}

export const terms: Record<Tool, string> = {
  screeb_discover: 'help guide supported capabilities',
  guardian_inspect: 'account character classes slots outfits loadouts presets inspect',
  inventory_search: 'owned guns perks vault rolls item loot quality duplicates postmaster',
  progress_guide: 'rank unlock aspects quests catalyst catalysts triumph weekly what next missing',
  build_design: 'recommend design optimize armor fashion pvp pve collection',
  build_preview: 'preview validate checks costs gaps approve kit',
  operation_status: 'status progress verify finished saved pending',
  gear_move: 'transfer equip gun vault withdraw',
  gear_configure: 'socket perk mod shader ornament artifact fragment',
  loadout_save: 'snapshot save current overwrite',
  loadout_equip: 'recall equip loadout',
  loadout_style: 'rename color icon',
  build_execute: 'start execute approved build',
  operation_update: 'resume retry stop pause cancel skip revise',
  preferences_update: 'preferences remember preset outfits',
  loot_checkpoint: 'baseline checkpoint track drops',
}

export const describe = (name: Tool, entry: Entry) => {
  const fields = entry.schema.shape

  return { tool: name, description: entry.description, effect: entry.effect, arguments: Object.keys(fields), example: examples[name] }
}
