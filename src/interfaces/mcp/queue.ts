import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BungieClient } from '../../domain/game.ts';
import type { BatchTools } from '../../application/queue/batch.ts';
import { artifactPolicy, id, membershipId, characterId, textFilter, socketChange, appearance, slotNumber, readOnly, write } from './schemas.ts';
import { progressView } from '../../application/queue/progress.ts';
import { toolResult } from './result.ts';

const selection = z.object({
  ...artifactPolicy, label:textFilter, itemIds:z.array(id).min(1).max(10), sockets:z.array(socketChange).max(60).default([]),
  appearance:appearance.optional(), slot:slotNumber.optional(), overwrite:z.boolean().default(false)
}).strict();

const group=z.array(selection.extend({characterId:characterId.optional()})).min(1).max(10);

export function registerQueue(server:McpServer, client:Pick<BungieClient,'membership'>, batch:BatchTools,
  review:boolean, nativeTasks:boolean) {
  const respond = <T>(run: () => Promise<T>) => toolResult(run, review);
  server.registerTool('preview_build_queue', {
    description: 'Preferred for saving even one build with mods. Preview one to ten builds for one character. For a full grid include up to ten more in nextBuilds. Both batches are planned together and run in order under one approval. Background execution handles stale reads automatically once approved and started. Accepts hand-built or generated selections directly. Include the artifact instance as a tenth item for artifact perks. Use sockets for free perk changes. Unspecified slots default to distinct empty slots. Plans the minimum vault moves needed to free full inventory slots. Equip requests include necessary vault moves. Report them afterward without asking separately. Includes automatic Legendary swaps for items equipped on other characters. Omit the conflicting worn Exotic to resolve its slot automatically. Shows gear origins, Exotic release order, mod costs, style changes and overwrites. A blocked preview may include free alternatives and in-game upgrade options.',
    inputSchema: { membershipId, characterId, nextBuilds:group.optional(), keepOnCharacter: z.array(id).max(100).optional()
      .describe('Instance IDs to exclude from proposed vault moves.'), builds: group }, annotations: { ...write, title: 'Preview a loadout collection' },
  }, (args) => respond(async () => {
    if ([...args.builds,...(args.nextBuilds ?? [])].some(b => b.characterId && b.characterId !== args.characterId)) throw new Error('Choose one character per collection.');
    return batch.preview(await client.membership(args.membershipId), args.characterId, args.builds, args.keepOnCharacter, args.nextBuilds);
  }));

  const waitSeconds = z.number().int().min(0).max(20).optional()
    .describe('Maximum time to wait for a final result. Defaults to 18 seconds. Zero returns immediately. Native task clients receive a handle on start or resume.');
  server.registerTool('control_build_queue', {
    description: 'Start, pause, resume or cancel an approved collection. On pause or block, show outcome.message and ask decision.question. For decision.vaultApproval, ask about those exact moves. Only after explicit approval, use decision.vaultApproval as the control arguments. Dismissing a prompt leaves the queue paused. Cancel only on a clear request to abandon the remaining builds. Pass decision.revision for recovery. Skip and revise create fresh previews. Omit replacement to revise the vault plan only. Start and resume return a native background task when supported or wait briefly for confirmation. Stops between writes preserve completed changes.',
    inputSchema: { batchId: z.string().uuid(), approveVaultMoves: z.boolean().optional()
      .describe('Legacy collections only. Use true only after approval of a pending vault decision.'), action: z.enum(['start', 'pause', 'resume', 'cancel', 'skip', 'revise']),
      revision:z.string().uuid().optional(), replacement:selection.optional(), waitSeconds }, annotations: { ...write, title: 'Control a background loadout batch' },
  }, args => respond(async () => {
    const result = await batch.control(args.batchId, args.action, args.revision, args.approveVaultMoves, args.replacement);
    if (result.status!=='running' || nativeTasks) return result;
    return progressView(args.waitSeconds===0 ? result : await batch.status(args.batchId,args.waitSeconds ?? 18));
  }));

  server.registerTool('get_build_queue', {
    description: 'Wait for a final loadout outcome or return progress after a bounded wait. Running replies are brief. Use full=true to diagnose delays or inspect individual writes. Defaults to this connection’s latest batch. Read-only and safe to repeat while running.',
    inputSchema: { batchId: z.string().uuid().optional(), waitSeconds, full:z.boolean().optional() }, annotations: { ...readOnly, title: 'Check loadout batch progress' },
  }, args => respond(async () => progressView(await batch.status(args.batchId,args.waitSeconds ?? 18),args.full)));
}
