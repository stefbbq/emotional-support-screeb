import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { MAX_BUILD_ITEMS, MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { handler } from './catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import type { Preferences } from '../../domain/builds/ranking.ts'
import { LOADOUT_SLOTS, elementPosition } from '../../domain/loadouts/style.ts'
import { type Brief, type Mode, design } from '../../application/planning/design.ts'
import { appearance, armorGoals, artifactPolicy, characterId, id, membershipId, slotNumber, socketChange, textFilter } from './schemas.ts'
import { toolResult } from './result.ts'

export type PreferenceStore = {
  readPreferences(): Promise<Preferences | undefined>
  savePreferences(value?: Preferences): Promise<void>
  serialize<T>(run: () => Promise<T>): Promise<T>
}
const names = z.array(z.string().trim().min(1).max(limits.preferenceName)).max(limits.preferenceNames).optional()

export const preferences = z
  .object({
    explosivePve: z.boolean(),
    exoticWeapons: z.boolean(),
    variety: z.boolean(),
    grid: z.boolean(),
    prefer: names,
    avoid: names.describe('Exclude weapon names, instance IDs or types such as Sniper Rifle. Required and pinned gear wins.'),
    pve: names,
    pvp: names,
  })
  .partial()
  .strict()

const base = {
  excludeSaved: z.boolean().optional().describe('Exclude saved weapon and armor instances across all characters except explicit pins.'),
  armorMods: z.boolean().optional(),
  ...artifactPolicy,
  goal: z.string().max(limits.designGoal).optional(),
  role: textFilter,
  fireteam: textFilter,
  subclass: textFilter,
  slot: slotNumber.optional(),
  overwrite: z.boolean().optional(),
  appearance: appearance.optional(),
  required: names.describe('Exact instance IDs or gear, perk, mod and ability names that must be present.'),
  preferred: names.describe('Flexible choices. Use exact names or instance IDs.'),
  statGoals: z.object(armorGoals).strict().optional(),
  preferences: preferences.optional().describe('Overrides for this request only.'),
}

const submission = {
  itemIds: z.array(id).max(MAX_BUILD_ITEMS).optional(),
  sockets: z.array(socketChange).max(MAX_SOCKET_CHANGES).optional(),
}

const target = { membershipId, characterId }

export const registerDesign = (client: BungieClient, state: PreferenceStore) => {
  const run = (args: { characterId: string; membershipId?: string }, briefs: Brief[], mode: Mode) => {
    return toolResult(async () => {
      const slots = briefs.flatMap((b) => (b.slot ? [b.slot] : []))

      if (new Set(slots).size !== slots.length) throw Error('Use distinct loadout slots.')
      return design(client, await client.membership(args.membershipId), args.characterId, briefs, mode, await read())
    })
  }

  const read = async () => (await state.readPreferences()) ?? {}
  const designBuild = handler({ ...target, ...base }, (args) => run(args, [args], 'design'))

  const evaluateBuild = handler({ ...target, ...base, ...submission, mode: z.enum(['validate', 'fill', 'optimize']) }, (args) =>
    run(args, [args], args.mode),
  )

  const designCollection = handler(
    {
      ...target,
      goal: base.goal,
      preferences: base.preferences,
      grid: z.boolean().optional(),
      requests: z
        .array(z.object({ ...base, allowPrismatic: z.boolean().optional() }).strict())
        .min(1)
        .max(LOADOUT_SLOTS)
        .optional(),
    },
    (args) =>
      toolResult(async () => {
        const saved = await read()
        const grid = args.grid ?? args.preferences?.grid ?? (args.requests ? false : saved.grid)

        if (!grid && !args.requests) throw Error('Specify grid or one to twenty requests.')

        const requests: Brief[] = grid
          ? Array.from({ length: LOADOUT_SLOTS }, (_, i) => {
              const slot = i + 1,
                pos = elementPosition(slot)!

              return {
                slot,
                subclass: pos.element,
                role: ['primary', 'secondary', 'tertiary', 'pvp'][pos.column - 1],
                allowPrismatic: pos.column > 1,
                ...args.requests?.find((r) => r.slot === slot),
              }
            })
          : args.requests!

        if (grid && args.requests?.some((r) => !r.slot || r.slot > LOADOUT_SLOTS)) throw Error('Grid overrides require slots 1 through 20.')
        const slots = (args.requests ?? []).flatMap((r) => (r.slot ? [r.slot] : []))

        if (new Set(slots).size !== slots.length) throw Error('Use distinct loadout slots.')
        return design(
          client,
          await client.membership(args.membershipId),
          args.characterId,
          requests.map((r) => ({ goal: args.goal, ...r, preferences: { ...args.preferences, ...r.preferences } })),
          'design',
          saved,
        )
      }),
  )

  const getBuildPreferences = handler({}, () => toolResult(read))

  const setBuildPreferences = handler({ action: z.enum(['update', 'clear']), values: preferences.optional() }, (args) =>
    toolResult(() =>
      state.serialize(async () => {
        if ((args.action === 'update') !== !!args.values) throw Error('Supply values only for update.')
        const value = args.values ? { ...(await read()), ...args.values } : undefined

        await state.savePreferences(value)
        return value ?? {}
      }),
    ),
  )

  return { designBuild, evaluateBuild, designCollection, getBuildPreferences, setBuildPreferences }
}
