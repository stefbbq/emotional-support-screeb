import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import type {BungieClient} from '../../domain/game.ts';
import type {Preferences} from '../../domain/builds/ranking.ts';
import {elementPosition} from '../../domain/loadouts/style.ts';
import {design,type Brief,type Mode} from '../../application/planning/design.ts';
import {id,characterId,membershipId,slotNumber,socketChange,artifactPolicy,textFilter,armorGoals,appearance,readOnly,write} from './schemas.ts';
import {toolResult} from './result.ts';

export type PreferenceStore={
  readPreferences():Promise<Preferences|undefined>;
  savePreferences(value?:Preferences):Promise<void>;
  serialize<T>(run:()=>Promise<T>):Promise<T>;
};
const names=z.array(z.string().trim().min(1).max(80)).max(20).optional();
const preferences=z.object({explosivePve:z.boolean(),exoticWeapons:z.boolean(),variety:z.boolean(),
  grid:z.boolean(),prefer:names,avoid:names,pve:names,pvp:names}).partial().strict();
const base={...artifactPolicy,goal:z.string().max(300).optional(),role:textFilter,fireteam:textFilter,subclass:textFilter,
  slot:slotNumber.optional(),overwrite:z.boolean().optional(),appearance:appearance.optional(),
  required:names.describe('Exact instance IDs or gear, perk, mod and ability names that must be present.'),
  preferred:names.describe('Flexible choices. Use exact names or instance IDs.'),statGoals:z.object(armorGoals).strict().optional(),
  preferences:preferences.optional().describe('Overrides for this request only.')};
const submission={itemIds:z.array(id).max(10).optional(),sockets:z.array(socketChange).max(60).optional()};
const target={membershipId,characterId};
export function registerDesign(server:McpServer,client:BungieClient,state:PreferenceStore,review:boolean){
  const respond=<T>(run:()=>Promise<T>)=>toolResult(run,review);
  const read=async()=>await state.readPreferences()??{};
  function run(args:{characterId:string;membershipId?:string},briefs:Brief[],mode:Mode){
    return respond(async()=>{
      const slots=briefs.flatMap(b=>b.slot?[b.slot]:[]);
      if(new Set(slots).size!==slots.length) throw Error('Use distinct loadout slots.');
      return design(client,await client.membership(args.membershipId),args.characterId,briefs,mode,await read());
    });
  }
  server.registerTool('design_build',{
    description:'Delegate one build to Screeb. Start from a goal, hard requirements and flexible preferences. Returns owned gear, loop and preview inputs. For your own exact build go straight to preview or request an optional review. Read only.',
    inputSchema:{...target,...base},annotations:{...readOnly,title:'Design a build from a goal'}
  },args=>run(args,[args],'design'));
  server.registerTool('evaluate_build',{
    description:'Optional review of your hand-built kit. validate preserves the submitted choices, fill locks your items and sockets and completes gaps, optimize may replace anything except required choices. Preview still checks inventory, live costs and destinations. No approval or writes.',
    inputSchema:{...target,...base,...submission,mode:z.enum(['validate','fill','optimize'])},
    annotations:{...readOnly,title:'Check or improve a submitted build'}
  },args=>run(args,[args],args.mode));
  server.registerTool('design_collection',{
    description:'Delegate up to 20 coordinated builds. Use grid for Solar, Arc, Void, Stasis and Strand rows with PvP fourth, or give individual requests. Pass builds and nextBuilds together to a fresh collection preview. Resolve gaps and overwrite permissions first.',
    inputSchema:{...target,goal:base.goal,preferences:base.preferences,grid:z.boolean().optional(),
      requests:z.array(z.object({...base,allowPrismatic:z.boolean().optional()}).strict()).min(1).max(20).optional()},
    annotations:{...readOnly,title:'Design a coordinated loadout collection'}
  },args=>respond(async()=>{
    const saved=await read();
    const grid=args.grid??args.preferences?.grid??(args.requests?false:saved.grid);
    if(!grid && !args.requests) throw Error('Specify grid or one to twenty requests.');
    const requests:Brief[]=grid?Array.from({length:20},(_,i)=>{
      const slot=i+1,pos=elementPosition(slot)!;
      return {slot,subclass:pos.element,role:['primary','secondary','tertiary','pvp'][pos.column-1],
        allowPrismatic:pos.column>1, ...args.requests?.find(r=>r.slot===slot)};
    }):args.requests!;
    if(grid && args.requests?.some(r=>!r.slot||r.slot>20)) throw Error('Grid overrides require slots 1 through 20.');
    const slots=(args.requests??[]).flatMap(r=>r.slot?[r.slot]:[]);
    if(new Set(slots).size!==slots.length) throw Error('Use distinct loadout slots.');
    return design(client,await client.membership(args.membershipId),args.characterId,
      requests.map(r=>({goal:args.goal,...r,preferences:{...args.preferences,...r.preferences}})),'design',saved);
  }));
  server.registerTool('get_build_preferences',{description:'Read explicitly saved account-wide build defaults.',
    inputSchema:{},annotations:{...readOnly,title:'View saved build preferences'}},()=>respond(read));
  server.registerTool('set_build_preferences',{
    description:'Only on explicit request, save or clear account-wide build preferences. Update merges fields and replaces lists. Stored until cleared or account data deleted. No Destiny gear changes.',
    inputSchema:{action:z.enum(['update','clear']),values:preferences.optional()},
    annotations:{...write,title:'Update saved build preferences'}
  },args=>respond(()=>state.serialize(async()=>{
    if((args.action==='update')!==!!args.values) throw Error('Supply values only for update.');
    const value=args.values?{...await read(),...args.values}:undefined;
    await state.savePreferences(value);
    return value??{};
  })));
}
