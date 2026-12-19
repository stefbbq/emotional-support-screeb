import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import type {BungieClient} from '../../domain/game.ts';
import {kinds,slots} from '../../domain/inventory/fashion.ts';
import {fashion} from '../../application/planning/fashion.ts';
import {setSockets} from '../../application/execution/direct.ts';
import type {ToolContext} from './tools.ts';
import {toolResult} from './result.ts';
import {membershipId,characterId,id,hash,textFilter,page,write} from './schemas.ts';

export function registerFashion(server:McpServer,client:BungieClient,state:ToolContext,review:boolean,canWrite:boolean){
  const name=z.string().trim().min(1).max(60).optional();
  const piece=z.object({shader:hash.optional(),ornament:hash.optional()}).strict();
  server.registerTool('fashion_loadout',{
    description:'Design armor fashion, search unlocked shaders and ornaments, or manage named outfits independently of gear. Preview with a theme, subclass or preset. Unspecified slots use equipped armor. For a planned build merge returned sockets into its sockets. Save captures the full look without changing gear. Only save, overwrite or delete on request. Apply to equipped armor only after explicit approval of a ready preview. Repeat its exact inputs with approval. No unlocks or spending.',
    inputSchema:{
      action:z.enum(canWrite?['options','preview','list','save','delete','apply']:['options','preview','list','save','delete']).default('preview'),
      membershipId,characterId:characterId.optional().describe('Required except list and delete.'),
      name:name.describe('Destination for save or delete.'),preset:name.describe('Saved outfit to use as the starting point.'),
      goal:z.string().trim().min(1).max(200).optional(),subclass:textFilter,
      armorIds:z.array(id).min(1).max(5).optional().describe('Optional exact armor instances for planned builds.'),
      shader:hash.optional().describe('Shader hash for every slot. Per-piece choices take priority.'),
      pieces:z.partialRecord(z.enum(slots),piece).optional(),
      query:textFilter,kind:z.enum(kinds).optional(),slot:z.enum(slots).optional(),...page,
      overwrite:z.boolean().optional(),approval:z.string().regex(/^[a-f0-9]{64}$/).optional()
    },annotations:{...write,title:'Design and manage armor fashion'}
  },args=>toolResult(async()=>{
    const run=()=>fashion(client,state,args,canWrite?(changes,expected)=>setSockets(client,state,{
      membershipId:args.membershipId,characterId:args.characterId!,changes,expected,preview:false}):undefined);
    if(['list','options','preview'].includes(args.action)) return run();
    return state.serialize(async()=>{
      if(args.action==='apply') await state.batch.checkIdle();
      return run();
    });
  },review));
}
