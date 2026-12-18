import {composeClient,type BungieClient,type Definition,type Membership} from '../../domain/game.ts';
import {type GearProfile,type ItemDetails,inventoryComponents,artifactBucket} from '../../domain/inventory/inventory.ts';
import {elementOf} from '../../domain/loadouts/style.ts';
import {artifactPool,chooseArtifact,disabledArtifact,localArtifacts} from './artifact.ts';
import {inventory,catalogPlug} from './search.ts';
import {isCrucible} from './armor.ts';
import type {Selection} from '../execution/operations.ts';

// Scoped to one player and one read. Never reuse these promises for execution.
export async function snapshot(base:BungieClient,member:Membership,characterId:string,
  profile=base.profile<GearProfile>(member,[...inventoryComponents,103,206,300,304,305,310]), artifacts=true) {
  const data=await profile;
  const definitions=new Map<string,Promise<Definition|undefined>>();
  const items=new Map<string,Promise<ItemDetails>>();
  const version=base.catalogVersion();
  const client=composeClient(base,{
    catalogVersion:()=>version,
    profile:async<T>()=>data as T,
    definition:(type,h)=>{
      const key=type+':'+h;
      if(!definitions.has(key)) definitions.set(key,base.definition(type,h));
      return definitions.get(key)!;
    },
    item:<T>(m:Membership,id:string)=>{
      if(!items.has(id)) items.set(id,base.item<ItemDetails>(m,id,[300,305,307,310]));
      return items.get(id)! as Promise<T>;
    }
  });
  const [inventoryData,pool]=await Promise.all([inventory(client,data,{characterId}),
    artifacts?artifactPool(client,member,data,characterId):[]]);
  return {client,profile:data,inventoryData,pool};
}

type Input=Pick<Selection,'itemIds'|'sockets'|'activity'|'artifact'>;
export const skipArtifact=(b:Input)=>b.artifact==='keep' || disabledArtifact(b.activity);
export async function resolveArtifacts<T extends Input>(client:BungieClient,member:Membership,profile:GearProfile,
  characterId:string,builds:T[]) {
  const local=new Set(localArtifacts(profile,characterId).map(a=>a.itemInstanceId!));
  const explicit=(b:T)=>b.itemIds.some(id=>local.has(id)) || b.sockets.some(s=>local.has(s.itemId));
  if(!local.size) return builds;
  if(builds.some(b=>skipArtifact(b) && explicit(b))) throw Error('Remove explicit artifact changes for Glory, Trials or keep mode.');
  if(!builds.some(b=>!skipArtifact(b) && !explicit(b))) return builds;
  const {pool,inventoryData:{rows}}=await snapshot(client,member,characterId,Promise.resolve(profile));
  return builds.map(b=>{
    if(skipArtifact(b) || explicit(b)) return b;
    const selected=rows.filter(r=>b.itemIds.includes(r.itemId!));
    const kit=[...selected,...rows.filter(r=>r.characterId===characterId && r.location==='equipped' &&
      !selected.some(s=>s.slot===r.slot))];
    const element=elementOf(kit.find(r=>r.kind==='subclass')?.name);
    const effects=kit.filter(r=>r.kind!=='artifact').flatMap(r=>(profile.itemComponents?.sockets?.data?.[r.itemId!]?.sockets ?? []).map((s,i)=>{
      const hash=b.sockets.find(c=>c.itemId===r.itemId && c.socketIndex===i)?.plugHash ?? s.plugHash;
      return hash && s.isEnabled!==false ? catalogPlug(hash)?.effect : '';
    })).join(' ');
    const choice=chooseArtifact(pool,element,kit.filter(r=>r.kind==='weapon'),isCrucible(b.activity??''),effects);
    if(!choice?.score) return b;
    const sockets=choice.changes.map(({socketIndex,plugHash})=>({itemId:choice.itemId,socketIndex,plugHash}));
    if(b.sockets.length+sockets.length>60) throw Error('Too many sockets including automatic artifact perks.');
    return {...b,itemIds:[...b.itemIds,choice.itemId],sockets:[...b.sockets,...sockets]};
  });
}
export function currentArtifact(profile:GearProfile,id:string){
  return profile.characterEquipment?.data?.[id]?.items.find(i=>i.bucketHash===artifactBucket)?.itemInstanceId;
}
