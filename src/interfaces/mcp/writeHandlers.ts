// The handlers that change gear, sockets or loadout slots. Each waits its turn behind a running queue.
import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { MAX_BUILD_ITEMS, MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { handler } from './catalog.ts'
import type { ToolContext } from './tools.ts'
import type { BungieClient } from '../../domain/game.ts'
import { customizeSlot, runBuild, saveSlot, verifyOperation } from '../../application/execution/builds.ts'
import { equipCarried, equipSelection, equipSlot, setSockets, transferOne } from '../../application/execution/direct.ts'
import {
  appearance,
  artifactPolicy,
  characterId,
  expectedBuild,
  id,
  membershipId,
  slotNumber,
  socketChange,
  textFilter,
} from './schemas.ts'
import { toolResult } from './result.ts'

export const registerWrites = (client: BungieClient, state: ToolContext) => {
  const respond = <T>(run: () => Promise<T>) => toolResult(run)

  const mutate = <T>(run: () => Promise<T>) =>
    respond(() =>
      state.serialize(async () => {
        await state.batch.checkIdle()
        return run()
      }),
    )

  const verifyLoadoutHandler = handler(
    { membershipId, operationId: z.string().min(limits.operationId.min).max(limits.operationId.max) },
    (args) => respond(() => verifyOperation(client, state, args)),
  )

  const customizeLoadout = handler(
    { membershipId, characterId, slot: slotNumber, appearance, preview: z.boolean().default(true) },
    (args) => mutate(() => customizeSlot(client, state, args)),
  )

  const applyBuild = handler(
    {
      membershipId,
      characterId,
      ...artifactPolicy,
      planId: z.string().min(limits.operationId.min).max(limits.operationId.max).optional(),
      itemIds: z.array(id).min(1).max(MAX_BUILD_ITEMS).optional(),
      replacements: z
        .array(z.object({ equippedId: id, replacementId: id }))
        .max(limits.replacements)
        .optional(),
      sockets: z.array(socketChange).max(MAX_SOCKET_CHANGES).optional(),
      slot: slotNumber.optional(),
      firstEmpty: z.boolean().optional(),
      appearance: appearance.optional(),
      overwrite: z.boolean().optional(),
      preview: z.boolean().default(true),
    },
    (args) => (args.preview ? respond : mutate)(() => runBuild(client, state, args)),
  )

  const equipBuild = handler(
    { membershipId, characterId, itemIds: z.array(id).min(1).max(MAX_BUILD_ITEMS), preview: z.boolean().default(true) },
    (args) => mutate(async () => equipSelection(client, state, args)),
  )

  const setBuildSockets = handler(
    { membershipId, characterId, changes: z.array(socketChange).min(1).max(limits.socketEdits), preview: z.boolean().default(true) },
    (args) => mutate(async () => setSockets(client, state, args)),
  )

  const transferGear = handler(
    {
      membershipId,
      characterId,
      itemId: id,
      toVault: z.boolean(),
      makeRoom: z.boolean().optional().describe('When withdrawing for an equip request, set true to make room automatically.'),
    },
    (args) => mutate(async () => transferOne(client, state, args)),
  )

  const equipGear = handler({ membershipId, characterId, itemIds: z.array(id).min(1).max(limits.equippedItems) }, (args) =>
    mutate(async () => equipCarried(client, state, args)),
  )

  const equipLoadout = handler({ membershipId, characterId, slot: slotNumber }, (args) =>
    mutate(async () => equipSlot(client, state, args)),
  )

  const saveLoadout = handler(
    {
      membershipId,
      characterId,
      slot: slotNumber,
      appearance: appearance.optional(),
      overwrite: z.boolean().default(false),
      expectedSubclass: textFilter,
      expected: expectedBuild.optional(),
    },
    (args) => mutate(() => saveSlot(client, state, args)),
  )

  return {
    verifyLoadout: verifyLoadoutHandler,
    customizeLoadout,
    applyBuild,
    equipBuild,
    setBuildSockets,
    transferGear,
    equipGear,
    equipLoadout,
    saveLoadout,
  }
}
