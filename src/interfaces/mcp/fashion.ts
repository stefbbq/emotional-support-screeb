import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { ARMOR_SLOTS } from '../../domain/inventory/inventory.ts'
import { handler } from './catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import { kinds, slots } from '../../domain/inventory/fashion.ts'
import { fashion } from '../../application/planning/fashion.ts'
import { setSockets } from '../../application/execution/direct.ts'
import type { ToolContext } from './tools.ts'
import { toolResult } from './result.ts'
import { characterId, hash, id, membershipId, page, textFilter } from './schemas.ts'

export const registerFashion = (client: BungieClient, state: ToolContext, canWrite: boolean) => {
  const name = z.string().trim().min(1).max(limits.outfitName).optional()
  const piece = z.object({ shader: hash.optional(), ornament: hash.optional() }).strict()

  const fashionLoadout = handler(
    {
      action: z
        .enum(canWrite ? ['options', 'preview', 'list', 'save', 'delete', 'apply'] : ['options', 'preview', 'list', 'save', 'delete'])
        .default('preview'),
      membershipId,
      characterId: characterId.optional().describe('Required except list and delete.'),
      name: name.describe('Destination for save or delete.'),
      preset: name.describe('Saved outfit to use as the starting point.'),
      goal: z.string().trim().min(1).max(limits.goal).optional(),
      subclass: textFilter,
      armorIds: z.array(id).min(1).max(ARMOR_SLOTS).optional().describe('Optional exact armor instances for planned builds.'),
      shader: hash.optional().describe('Shader hash for every slot. Per-piece choices take priority.'),
      pieces: z.partialRecord(z.enum(slots), piece).optional(),
      query: textFilter,
      kind: z.enum(kinds).optional(),
      slot: z.enum(slots).optional(),
      ...page,
      overwrite: z.boolean().optional(),
      approval: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    },
    (args) =>
      toolResult(async () => {
        const run = () =>
          fashion(
            client,
            state,
            args,
            canWrite
              ? (changes, expected) =>
                  setSockets(client, state, {
                    membershipId: args.membershipId,
                    characterId: args.characterId!,
                    changes,
                    expected,
                    preview: false,
                  })
              : undefined,
          )

        if (['list', 'options', 'preview'].includes(args.action)) return run()
        return state.serialize(async () => {
          if (args.action === 'apply') await state.batch.checkIdle()
          return run()
        })
      }),
  )

  return { fashionLoadout }
}
