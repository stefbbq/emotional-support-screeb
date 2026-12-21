import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { MAX_BUILD_ITEMS, MAX_PREVIEW_BUILDS, MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { handler } from './catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import { type BatchTools, STATUS_WAIT_SECONDS } from '../../application/queue/batch.ts'
import { appearance, artifactPolicy, characterId, hash, id, membershipId, slotNumber, socketChange, textFilter } from './schemas.ts'
import { progressView } from '../../application/queue/progress.ts'
import { toolResult } from './result.ts'

const selection = z
  .object({
    ...artifactPolicy,
    label: textFilter,
    itemIds: z.array(id).min(1).max(MAX_BUILD_ITEMS),
    sockets: z
      .array(
        socketChange
          .extend({ fallbackShader: hash.optional().describe('Optional approved alternate shader for this exact socket.') })
          .strict(),
      )
      .max(MAX_SOCKET_CHANGES)
      .default([]),
    appearance: appearance.optional(),
    slot: slotNumber.optional(),
    overwrite: z.boolean().default(false),
  })
  .strict()

const group = z
  .array(selection.extend({ characterId: characterId.optional() }))
  .min(1)
  .max(MAX_PREVIEW_BUILDS)

export const registerQueue = (client: Pick<BungieClient, 'membership'>, batch: BatchTools, nativeTasks: boolean) => {
  const respond = <T>(run: () => Promise<T>) => toolResult(run)

  const previewBuildQueue = handler(
    {
      membershipId,
      characterId,
      nextBuilds: group.optional(),
      keepOnCharacter: z.array(id).max(limits.keptItems).optional().describe('Instance IDs to exclude from proposed vault moves.'),
      builds: group,
    },
    (args) =>
      respond(async () => {
        if ([...args.builds, ...(args.nextBuilds ?? [])].some((b) => b.characterId && b.characterId !== args.characterId))
          throw new Error('Choose one character per collection.')
        return batch.preview(
          await client.membership(args.membershipId),
          args.characterId,
          args.builds,
          args.keepOnCharacter,
          args.nextBuilds,
        )
      }),
  )

  const waitSeconds = z
    .number()
    .int()
    .min(0)
    .max(limits.waitSeconds)
    .optional()
    .describe(
      'Maximum time to wait for a final result. Defaults to 18 seconds. Zero returns immediately. Native task clients receive a handle on start or resume.',
    )

  const controlBuildQueue = handler(
    {
      batchId: z.string().uuid(),
      approveVaultMoves: z
        .boolean()
        .optional()
        .describe('Legacy collections only. Use true only after approval of a pending vault decision.'),
      action: z.enum(['start', 'pause', 'resume', 'cancel', 'skip', 'revise']),
      revision: z.string().uuid().optional(),
      replacement: selection.optional(),
      waitSeconds,
    },
    (args) =>
      respond(async () => {
        const result = await batch.control(args.batchId, args.action, args.revision, args.approveVaultMoves, args.replacement)

        if (result.status !== 'running' || nativeTasks) return result
        return progressView(args.waitSeconds === 0 ? result : await batch.status(args.batchId, args.waitSeconds ?? STATUS_WAIT_SECONDS))
      }),
  )

  const getBuildQueue = handler({ batchId: z.string().uuid().optional(), waitSeconds, full: z.boolean().optional() }, (args) =>
    respond(async () => progressView(await batch.status(args.batchId, args.waitSeconds ?? STATUS_WAIT_SECONDS), args.full)),
  )

  return { previewBuildQueue, controlBuildQueue, getBuildQueue }
}
