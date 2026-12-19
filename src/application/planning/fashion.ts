import type {BungieClient} from '../../domain/game.ts';
import {gearSlots,inventoryComponents,itemDefinition,listOwned,requireCharacter,type GearProfile,type ItemDetails} from '../../domain/inventory/inventory.ts';
import {cosmetic,designLook,kinds,normalize,planLook,slots,type Kind,type Look,type Piece,type Preset,type Slot} from '../../domain/inventory/fashion.ts';
import {socketChoices,type SocketChange} from './sockets.ts';

export interface Wardrobe {
  readLooks():Promise<Preset[]|undefined>;
  saveLooks(data:Preset[]):Promise<void>;
}
type Request={
  action:'list'|'options'|'preview'|'save'|'delete'|'apply';
  name?:string; preset?:string; membershipId?:string; characterId?:string; armorIds?:string[];
  goal?:string; subclass?:string; shader?:number; pieces?:Look; overwrite?:boolean;
  slot?:Slot; kind?:Kind; query?:string; offset:number; limit:number; approval?:string;
};

async function readPieces(client:BungieClient,args:Request,characterId:string) {
  const membership=await client.membership(args.membershipId);
  const profile=await client.profile<GearProfile>(membership,[...inventoryComponents,305],'approval');
  const target=requireCharacter(profile,characterId);
  const owned=listOwned(profile);
  const equipped=[...owned.values()].filter(i=>i.characterId===characterId && i.location==='equipped' && slots.includes(gearSlots[i.bucketHash] as Slot));
  const selected=args.armorIds??[];
  const rows=await Promise.all([...new Set([...selected,...equipped.map(i=>i.itemInstanceId)])].map(async itemId=>{
    const row=owned.get(itemId);
    if(!row || row.location==='postmaster') throw Error('Armor unavailable: '+itemId);
    const [def,item]=await Promise.all([client.definition(itemDefinition,row.itemHash),client.item<ItemDetails>(membership,itemId,[300,305,310])]);
    const slot=gearSlots[def?.inventory?.bucketTypeHash??row.bucketHash] as Slot;
    if(def?.itemType!==2 || !slots.includes(slot) || (def.classType!==undefined && def.classType<3 && target.classType!==def.classType)
        || item.item?.data?.itemInstanceId!==itemId || item.item.data.itemHash!==row.itemHash || !item.sockets?.data)
      throw Error('Cannot confirm compatible armor and sockets for '+itemId+'.');
    const piece:Piece={slot,itemId,name:def.displayProperties?.name??slot,equipped:row.location==='equipped'&&row.characterId===characterId,channels:{}};
    for(const [index,s] of item.sockets.data.sockets.entries()){
      if(s.isVisible===false || s.isEnabled===false || !s.plugHash) continue;
      const current=cosmetic(s.plugHash);
      const initial=cosmetic(def.sockets?.socketEntries?.[index]?.singleInitialItemHash??0);
      const kind=current?.kind??initial?.kind;
      if(!kind) continue;
      const live=profile.itemComponents?.sockets?.data?.[itemId]?.sockets[index];
      if(live && live.plugHash!==s.plugHash) throw Error('Bungie socket snapshots disagree for '+piece.name+'. Preview again shortly.');
      const choices=await socketChoices(client,def,item,profile,characterId,index,false);
      const options=choices.flatMap(c=>{
        const o=cosmetic(c.plugHash);
        return o?.kind===kind && c.source!=='definition' && c.canInsert===true && !c.failureIndexes?.length?[o]:[];
      });
      piece.channels[kind]={index,current:s.plugHash,options};
    }
    return piece;
  }));
  const overrides=rows.filter(p=>selected.includes(p.itemId));
  if(new Set(overrides.map(p=>p.slot)).size!==selected.length) throw Error('Supply at most one armor item per slot.');
  const pieces=slots.flatMap(slot=>rows.find(p=>p.slot===slot)??[]);
  if(!pieces.length) throw Error('No equipped armor was returned.');
  return pieces;
}

function browse(pieces:Piece[],args:Request){
  const matches=new Map<number,{hash:number;kind:Kind;name:string;slots:Slot[]}>();
  const query=normalize(args.query??'');
  for(const piece of pieces) for(const kind of kinds){
    if((args.slot && piece.slot!==args.slot)||(args.kind && kind!==args.kind)) continue;
    for(const o of piece.channels[kind]?.options??[]){
      if(!normalize(o.name).includes(query)) continue;
      const entry=matches.get(o.hash)??{...o,slots:[] as Slot[]};
      entry.slots.push(piece.slot);
      matches.set(o.hash,entry);
    }
  }
  const options=[...matches.values()].sort((a,b)=>a.name.localeCompare(b.name)||a.hash-b.hash);
  const end=args.offset+args.limit;
  return {total:options.length,options:options.slice(args.offset,end),nextOffset:end<options.length?end:null};
}

export async function fashion(client:BungieClient,store:Wardrobe,args:Request,
  apply?: (changes:SocketChange[],expected:Record<string,number>)=>Promise<unknown>){
  const saved=await store.readLooks()??[];
  const find=(name:string)=>saved.find(p=>normalize(p.name)===normalize(name));
  if(args.action==='list') return {presets:saved.map(p=>p.name)};
  if(args.action==='delete'){
    const entry=args.name && find(args.name);
    if(!entry) throw Error('Specify an existing preset name.');
    await store.saveLooks(saved.filter(p=>p!==entry));
    return {deleted:entry.name};
  }
  const {characterId}=args;
  if(!characterId) throw Error('Choose a character for this outfit.');
  if(args.action==='apply' && !apply) throw Error('Gear permission is required to apply fashion.');
  const source=args.preset?find(args.preset):undefined;
  if(args.preset && !source) throw Error('Unknown fashion preset.');
  const pieces=await readPieces(client,args,characterId);
  if(args.action==='options') return browse(pieces,args);
  const brief=[args.goal,args.subclass].filter(Boolean).join(' ');
  const ideas=brief?designLook(pieces,brief):{};
  const wanted:Look={};
  for(const slot of slots){
    const choices={...ideas[slot],...source?.look[slot],...(args.shader && pieces.some(p=>p.slot===slot)?{shader:args.shader}:{}),...args.pieces?.[slot]};
    if(Object.keys(choices).length) wanted[slot]=choices;
  }
  const plan=planLook(pieces,wanted);
  if(brief && !Object.keys(ideas).length && !Object.keys(wanted).length) {
    plan.issues.push('No matching unlocked cosmetics. Search options or try a different theme.');
    plan.ready=false;
  }
  const note=brief?'Suggested from set names and curated shader pairings. Unmatched pieces keep their current appearance.':undefined;
  if(args.action==='save'){
    const name=args.name;
    if(!name) throw Error('Name the outfit to save.');
    if(!plan.ready) return {...plan,note,saved:false};
    const previous=find(name);
    if(previous && !args.overwrite) throw Error('That preset exists. Confirm overwrite or choose another name.');
    if(!previous && saved.length>=50) throw Error('Remove a preset before saving another. Limit 50.');
    await store.saveLooks([...saved.filter(p=>p!==previous),{name,look:plan.outfit}]);
    return {saved:name,outfit:plan.outfit,note};
  }
  const equipped=pieces.every(p=>p.equipped);
  // Bind approval to both the old appearance and the exact new instance sockets.
  const bytes=new TextEncoder().encode(JSON.stringify([characterId,args.membershipId,plan.preview,plan.changes]));
  const approval=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
  if(args.action==='apply'){
    if(!equipped || !plan.ready || args.approval!==approval) throw Error('Preview the current equipped armor again and approve the exact changes before applying.');
    if(!plan.changes.length) return {complete:true,changed:0};
    const expected=Object.fromEntries(pieces.flatMap(p=>Object.values(p.channels).map(c=>[p.itemId+':'+c.index,c.current])));
    return apply!(plan.changes,expected);
  }
  return {...plan,note,equipped,approval:plan.ready&&equipped&&apply?approval:undefined,
    next:!plan.ready?'Resolve the listed issues before applying.':!equipped?'Merge sockets into the planned build. No items moved.':
      !apply?'Gear permission required to apply.':plan.changes.length?'After player approval repeat these inputs with action apply and the approval value.':'Already wearing this outfit.'};
}
