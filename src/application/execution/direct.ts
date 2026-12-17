import type { BungieClient } from '../../domain/game.ts';
import { listOwned, gearSlots, inventoryComponents, itemDefinition, occupied, requireCharacter, requireLoadout, usableId,
  type GearProfile } from '../../domain/inventory/inventory.ts';
import { operation, type OperationStorage } from './operations.ts';
import type { SocketChange } from '../planning/sockets.ts';
import { planTransfers } from '../planning/vault.ts';
import { setBuildSockets } from './change-sockets.ts';
import { equipBuild, transfer } from './equip.ts';
import { checkEquipped } from './save.ts';

type Target = {membershipId?:string; characterId:string};

export async function transferOne(client:BungieClient, state:OperationStorage,
  args: Target & { itemId:string; toVault:boolean }) {
  const membership = await client.membership(args.membershipId);
  const profile = await client.profile<GearProfile>(membership, inventoryComponents,'approval');
  requireCharacter(profile, args.characterId);
  const items = args.toVault ? profile.characterInventories?.data?.[args.characterId]?.items : profile.profileInventory?.data?.items;
  const item = items?.find((item) => item.itemInstanceId === args.itemId);
  if (!item) throw new Error('The requested item is not in the source inventory.');
  const source = listOwned(profile).get(args.itemId);
  if (!source || source.location === 'postmaster' || ((source.transferStatus ?? 0) & 3))
    throw new Error('Item is unavailable for transfer.');
  const definition = await client.definition(itemDefinition,source.itemHash);
  if (!definition || definition.nonTransferrable) throw new Error('Unable to verify transfer eligibility.');
  if (!args.toVault) {
    const slot = gearSlots[definition.inventory?.bucketTypeHash ?? 0];
    const plan = await planTransfers(client,profile,args.characterId,[{item:source,definition,slot,moving:true}]);
    if (plan.problem) return {status:'blocked', ...plan.problem};
  }
  const journal = await operation(state,membership,{characterId:args.characterId,itemIds:[args.itemId],
    sockets:[],overwrite:false},undefined,args.toVault?'deposit':'withdraw');
  if (journal.data.completed) { journal.data.completed=false; journal.data.writes={}; }
  const key = (args.toVault?'vault:':'transfer:')+args.itemId;
  if (!journal.data.writes[key]) await transfer(client,membership,source,args.characterId,args.toVault,journal);
  const actual = listOwned(await client.profile<GearProfile>(membership,inventoryComponents)).get(args.itemId);
  if (args.toVault ? actual?.location!=='vault' : actual?.characterId!==args.characterId)
    return {status:'pending',operationId:journal.id,reason:'Confirm the destination before another transfer.'};
  journal.data.completed=true;
  await journal.persist();
  return { itemId: args.itemId, transferredTo: args.toVault ? 'vault' : args.characterId };
}

export async function equipCarried(client:BungieClient, state:OperationStorage,
  args: Target & { itemIds:string[] }) {
  const membership = await client.membership(args.membershipId);
  const profile = await client.profile<GearProfile>(membership, inventoryComponents,'approval');
  requireCharacter(profile, args.characterId);
  const equipped = new Set((profile.characterEquipment?.data?.[args.characterId]?.items ?? []).map((item) => item.itemInstanceId));
  const inventory = new Set((profile.characterInventories?.data?.[args.characterId]?.items ?? []).map((item) => item.itemInstanceId));
  const requested = [...new Set(args.itemIds)].filter((id) => !equipped.has(id));
  const missing = requested.filter((id) => !inventory.has(id));
  if (missing.length) throw new Error(`Transfer these items to this character first: ${missing.join(', ')}.`);
  if (!requested.length) return { alreadyEquipped: args.itemIds };
  const selection = {characterId:args.characterId,itemIds:[...new Set(args.itemIds)],sockets:[],overwrite:false};
  const journal = await operation(state,membership,selection,undefined,'equip');
  if (journal.data.completed) Object.assign(journal.data,{completed:false,equips:[],writes:{}});
  const applied = await equipBuild(client,membership,args.characterId,selection.itemIds,false,profile,journal);
  const results = requested.map(itemId=>({itemId,
    status:journal.data.equips?.flatMap(a=>a.items).findLast(row=>row.itemId===itemId)?.code ?? null}));
  const live = applied.complete && await client.profile<GearProfile>(membership,[200,205]);
  const success = !!live && (await checkEquipped(client,membership,live,args.characterId,selection)).matches;
  if (success) { journal.data.completed = true; await journal.persist(); }
  return { ...applied, success, pending:applied.pending || (applied.complete && !success), results,
    alreadyEquipped: args.itemIds.filter((id) => equipped.has(id)) };
}

export async function equipSlot(client:BungieClient, state:OperationStorage,
  args: Target & { slot:number }) {
  const membership = await client.membership(args.membershipId);
  const profile = await client.profile<GearProfile>(membership, [200, 206]);
  if (!occupied(requireLoadout(profile, args.characterId, args.slot))) throw new Error('That loadout slot is empty.');
  const itemIds = requireLoadout(profile,args.characterId,args.slot).items.map(i=>i.itemInstanceId).filter(usableId);
  const journal = await operation(state,membership,{characterId:args.characterId,
    itemIds,slot:args.slot,sockets:[],overwrite:false},undefined,'loadout');
  if (journal.data.completed) {journal.data.completed=false; journal.data.writes={};}
  if (!journal.data.writes.loadout) await journal.send(client,'loadout','/Destiny2/Actions/Loadouts/EquipLoadout/', {
    characterId: args.characterId, membershipType: membership.membershipType, loadoutIndex: args.slot - 1,
  });
  const live = await client.profile<GearProfile>(membership,[200,205]);
  const verified = await checkEquipped(client,membership,live,args.characterId,{itemIds});
  if (!verified.matches) return {status:'pending',operationId:journal.id,verification:verified};
  journal.data.completed = true;
  await journal.persist();
  return { equippedSlot: args.slot, characterId: args.characterId };
}

export async function setSockets(client:BungieClient, state:OperationStorage,
  args: Target & { changes:SocketChange[]; preview:boolean }) {
  const membership = await client.membership(args.membershipId);
  if (args.preview) return setBuildSockets(client,membership,args.characterId,args.changes,true);
  const journal = await operation(state,membership,{characterId:args.characterId,
    itemIds:[...new Set(args.changes.map(c=>c.itemId))],sockets:args.changes,overwrite:false},undefined,'sockets');
  if (journal.data.completed) {
    journal.data.writes={};
    journal.data.completed=false;
    delete journal.data.previousPlugs;
  }
  return setBuildSockets(client,membership,args.characterId,args.changes,false,journal);
}

export async function equipSelection(client:BungieClient, state:OperationStorage,
  args: Target & { itemIds:string[]; preview:boolean }) {
  const membership = await client.membership(args.membershipId);
  if (args.preview) return equipBuild(client, membership, args.characterId, args.itemIds, true);
  const selection = { characterId: args.characterId, itemIds: args.itemIds, sockets: [], overwrite: false };
  const journal = await operation(state, membership, selection, undefined, 'equip');
  if (journal.data.completed) {
    Object.assign(journal.data, { completed: false, equips: [], writes: {} });
  }
  const applied = await equipBuild(client, membership, args.characterId, args.itemIds, false, undefined, journal);
  if (applied.complete) {
    const live = await client.profile<GearProfile>(membership, [200, 205]);
    const verification = await checkEquipped(client, membership, live, args.characterId, selection);
    if (!verification.matches) return { ...applied, complete: false, pending: true, verification, reason: 'Checking equipment. Do not repeat accepted items.' };
    journal.data.completed = true;
    await journal.persist();
    return { ...applied, verification };
  }
  return applied;
}
