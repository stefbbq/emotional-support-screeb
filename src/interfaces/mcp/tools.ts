import { publishCatalog } from './catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import { type LootStore } from '../../application/loot/loot.ts'
import type { OperationStorage } from '../../application/execution/operations.ts'
import type { BatchTools } from '../../application/queue/batch.ts'
import { type PreferenceStore, registerDesign } from './design.ts'
import { registerFashion } from './fashion.ts'
import type { Wardrobe } from '../../application/planning/fashion.ts'
import { registerQueue } from './queue.ts'
import { registerGuardian } from './guardianHandlers.ts'
import { registerInventory } from './inventoryHandlers.ts'
import { registerProgress } from './progressHandlers.ts'
import { registerWrites } from './writeHandlers.ts'

export type ToolContext = Wardrobe &
  PreferenceStore &
  LootStore &
  OperationStorage & {
    batch: BatchTools
    previews: OperationStorage
    proposals: { remember(inputs: Record<string, unknown>): string; resolve(id: string): Record<string, unknown> }
  }

export const createDestinyMcp = (
  client: BungieClient,
  canWrite: boolean,
  state: ToolContext,
  resource: string,
  review = false,
  nativeTasks = false,
  browse = client,
) => {
  return publishCatalog(handlers(client, canWrite, state, review, nativeTasks, browse), resource, canWrite, review)
}

export const handlers = (
  client: BungieClient,
  canWrite: boolean,
  state: ToolContext,
  review: boolean,
  nativeTasks: boolean,
  browse: BungieClient,
) => {
  return {
    proposals: state.proposals,
    ...registerGuardian(client, state, browse),
    ...registerInventory(client, state, browse),
    ...registerProgress(client, review),
    ...registerWrites(client, state),
    ...registerDesign(browse, state),
    ...registerFashion(client, state, canWrite),
    ...registerQueue(client, state.batch, nativeTasks),
  }
}
