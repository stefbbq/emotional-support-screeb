import type { BungieClient, Membership } from '../../domain/game.ts';
import { artifactBucket, itemDefinition, type GearProfile, type Item, type ItemDetails } from '../../domain/inventory/inventory.ts';
import { catalogPlug, catalogVersion } from './search.ts';
import { describePlug, socketChoices } from './sockets.ts';

type Perk = {plugHash:number; name:string; effect:string};
type Available = {itemId:string; sockets:{socketIndex:number; choices:Perk[]; current?:Perk}[]; installed:number[]};
type Weapon = {type?:string; damage?:string};
const elements=['Solar','Void','Arc','Stasis','Strand'];

// Resolve once per comparison. An initial plug alone is not an unlock.
export async function availableArtifact(client:BungieClient, member:Membership, profile:GearProfile,
  characterId:string, artifact:Item):Promise<Available|undefined> {
  const itemId=artifact.itemInstanceId!;
  const [def,item,version]=await Promise.all([client.definition(itemDefinition,artifact.itemHash),
    client.item<ItemDetails>(member,itemId,[300,305,307,310]),client.catalogVersion?.()]);
  if (def?.inventory?.bucketTypeHash!==artifactBucket || item.item?.data?.itemInstanceId!==itemId ||
      !item.sockets?.data?.sockets) return;
  const installed:number[]=[];
  const sockets:Available['sockets']=[];
  const known=new Map<number,Perk|undefined>();
  let budget=32;
  const resolve=async(h:number)=>{
    if (!known.has(h)) {
      const local=version===catalogVersion ? catalogPlug(h) : undefined;
      const plug=local ? {...local,description:local.effect} : budget-- > 0 ? await describePlug(client,h) : undefined;
      known.set(h,plug?.category==='artifact_perks' && plug.name && plug.description ?
        {plugHash:h,name:plug.name,effect:plug.description}:undefined);
    }
    return known.get(h);
  };
  for (const [socketIndex,s] of item.sockets.data.sockets.entries()) {
    const initial=def.sockets?.socketEntries?.[socketIndex]?.singleInitialItemHash;
    if (s.plugHash && s.plugHash!==initial) installed.push(s.plugHash);
    if (!s.isEnabled || s.isVisible===false || !initial || !s.plugHash) continue;
    const current=initial===s.plugHash ? undefined : await resolve(s.plugHash);
    if (!current && initial!==s.plugHash) continue;
    const choices:Perk[]=[];
    for (const option of await socketChoices(client,def,item,profile,characterId,socketIndex,false)) {
      const h=option.plugHash;
      if (option.canInsert!==true || option.failureIndexes?.length ||
          !['item','unlocks'].includes(option.source)) continue;
      if (h===initial) continue;
      const perk=await resolve(h);
      if (perk) choices.push(perk);
    }
    if (choices.length) sockets.push({socketIndex,choices,current});
  }
  return {itemId,sockets,installed};
}

const families=/\b(linear fusion rifle|fusion rifle|auto rifle|pulse rifle|scout rifle|sniper rifle|trace rifle|machine gun|submachine gun|rocket launcher|grenade launcher|hand cannon|sidearm|shotgun|sword|glaive|bow)s?\b/gi;
function assess(perk:Perk, element:string|undefined, weapons:Weapon[], pvp:boolean) {
  const text=(perk.name+' '+perk.effect).toLowerCase();
  const types=[...text.matchAll(families)].map(m=>m[1]);
  const type=weapons.find(w=>w.type && types.includes(w.type.toLowerCase()))?.type;
  const matches=elements.filter(e=>new RegExp('\\b'+e+'\\b','i').test(text));
  const weapon=weapons.find(w=>w.damage && matches.includes(w.damage) &&
    new RegExp(w.damage+' (?:weapon|precision|final blow|damage)','i').test(text));
  const subclass=element && matches.includes(element);
  // Preserve general perks and ambiguous triggers. Replace only demonstrably
  // absent weapon families or elements, never an unknown or disabled plug.
  const mismatch=(types.length>0 && !type && weapons.length===3 && weapons.every(w=>w.type)) ||
    (matches.length>0 && !!element && element!=='Prismatic' && !subclass &&
      weapons.length===3 && weapons.every(w=>w.damage && !matches.includes(w.damage)) &&
      /weapon|precision final blow/.test(text));
  const unsuitable=mismatch || (types.length && !type) ||
    (pvp && /champion|combatant|barrier|overload|unstoppable/.test(text)) ||
    (/champion|anti-barrier|overload|unstoppable/.test(text) && !type) ||
    (matches.length && !subclass && !weapon) ||
    (matches.length && /(?:solar|void|arc|stasis|strand) (?:weapon|precision)/.test(text) && !weapon);
  const score=unsuitable ? 0 : (type?4:0)+(weapon?3:0)+(subclass?2:0);
  return {mismatch,score,match:type || weapon?.damage || element};
}

export function matchArtifact(available:Available, element:string|undefined, weapons:Weapon[], pvp:boolean) {
  const used=new Set(available.installed);
  const selected=[];
  const fit=(p:Perk)=>assess(p,element,weapons,pvp);
  const ordered=[...available.sockets].sort((a,b)=>Number(!!a.current)-Number(!!b.current) || a.choices.length-b.choices.length);
  for (const {socketIndex,choices,current} of ordered) {
    if (current && !fit(current).mismatch) continue;
    const ranked=choices.filter(p=>!used.has(p.plugHash)).map(p=>({...p,...fit(p)}))
      .filter(p=>p.score>0).sort((a,b)=>b.score-a.score || a.plugHash-b.plugHash);
    const pick=ranked[0];
    if (!pick) continue;
    used.add(pick.plugHash);
    selected.push({socketIndex,name:pick.name,effect:pick.effect,match:pick.match,plugHash:pick.plugHash,
      replaces:current?.name,previousPlug:current?.plugHash});
  }
  return selected;
}
