import { publishCatalog, handler } from './catalog.ts';
import { z } from 'zod';
import { PendingProfile, type BungieClient } from '../../domain/game.ts';
import { applyBuild as executeKit } from '../../application/execution/crafting.ts';
import { checkEquipped, saveBuild } from '../../application/execution/save.ts';
import { transferOne, equipCarried, equipSlot, setSockets, equipSelection } from '../../application/execution/direct.ts';
import { findBuildGear } from '../../application/planning/build-gear.ts';
import {
  classes, gearSlots, inventoryComponents, itemDefinition, occupied, requireCharacter, usableId,
  listOwned, type GearProfile, type Item, type ItemDetails,
} from '../../domain/inventory/inventory.ts';
import { recentLoot, type LootStore } from '../../application/loot/loot.ts';
import type { OperationStorage } from '../../application/execution/operations.ts';
import type { BatchTools } from '../../application/queue/batch.ts';
import {registerDesign,type PreferenceStore} from './design.ts';
import {registerFashion} from './fashion.ts';
import type {Wardrobe} from '../../application/planning/fashion.ts';
export type ToolContext = Wardrobe & PreferenceStore & LootStore & OperationStorage & {batch: BatchTools; previews: OperationStorage; proposals:{remember(inputs:Record<string,unknown>):string; resolve(id:string):Record<string,unknown>}};
import { inspectItem } from '../../application/planning/sockets.ts';
import {cosmetic} from '../../domain/inventory/fashion.ts';
import { inventory, searchInventory } from '../../application/planning/search.ts';
import { catalogPlug } from '../../domain/inventory/catalog.ts';
import { observation } from '../../application/execution/equipment.ts';
import { operation } from '../../application/execution/operations.ts';
import { artifactPolicy } from './schemas.ts';
import { compareBuilds } from '../../application/planning/compare.ts';
import { customize, describeStyle, elementPosition, presetMenu, verifyLoadout } from '../../application/execution/loadouts.ts';
import { nextSteps, questPage, type Milestone, type Profile } from '../../application/progression/progress.ts';
import { readJournal, questPath, weekly } from '../../application/progression/journey.ts';
import { evaluateLoot, auditLoadouts } from '../../application/planning/assessment.ts';
import { optimizeArmor } from '../../application/planning/optimizer.ts';
import { demoJournal } from '../../infrastructure/bungie/review-data.ts';

import { id, membershipId, characterId, slotNumber, page, slotName, hash, textFilter, statTargets, armorGoals, journalPage, appearance, filters, socketIndex, socketChange, expectedBuild } from './schemas.ts';

import { registerQueue } from './queue.ts';
import { toolResult } from './result.ts';

async function describeItem(client: BungieClient, item: Item, location: string) {
  const definition = await client.definition(itemDefinition, item.itemHash);
  return { name: definition?.displayProperties?.name, type: definition?.itemTypeDisplayName,
    itemHash: item.itemHash, itemId: item.itemInstanceId,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash], location };
}

export function createDestinyMcp(client: BungieClient, canWrite: boolean, state: ToolContext, resource: string, review = false, nativeTasks = false, browse = client) {
  return publishCatalog(handlers(client,canWrite,state,review,nativeTasks,browse),resource,canWrite,review);
}

export function handlers(client: BungieClient, canWrite: boolean, state: ToolContext, review: boolean, nativeTasks: boolean, browse: BungieClient) {
  const respond = <T>(run: () => Promise<T>) => toolResult(run);
  const mutate = <T>(run: () => Promise<T>) => respond(() => state.serialize(async () => {
    await state.batch.checkIdle();
    return run();
  }));

  const getAccount = handler({}, () => respond(async () => {
    const account = await client.account();
    return { bungieName: account.bungieNetUser.displayName,
      primaryMembershipId: account.primaryMembershipId,
      memberships: account.destinyMemberships.map(({ membershipId, membershipType, displayName }) =>
        ({ membershipId, membershipType, displayName })) };
  }));

  const getCharacters = handler({ membershipId }, ({ membershipId }) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(membershipId), [200]);
    return Object.values(profile.characters?.data ?? {}).map(({ characterId, classType, light, dateLastPlayed }) =>
      ({ characterId, classType, className: classes[classType], light, dateLastPlayed }));
  }));

  const getNextSteps = handler({ membershipId, characterId: characterId.optional(),
      className: z.enum(['Warlock', 'Hunter', 'Titan']).optional(),
      focus: z.enum(['overview', 'rank', 'unlocks', 'aspects']).default('overview') }, (args) => respond(() => nextSteps(client, args)));

  const getProgress = handler({ membershipId, characterId, ...page }, (args) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, 201, 202, 301]);
    requireCharacter(profile, args.characterId);
    return questPage(client, profile, args);
  }));

  const getRotation = handler(page, (args) => respond(async () => {
    const data = await client.request<Record<string, Milestone>>('/Destiny2/Milestones/', undefined, false);
    const milestones = Object.values(data);
    const results = await Promise.all(milestones.slice(args.offset, args.offset + args.limit).map(async (milestone) => {
      const definition = await client.definition('DestinyMilestoneDefinition', milestone.milestoneHash);
      const activities = await Promise.all((milestone.activities ?? []).slice(0, 2).map(async ({ activityHash }) => {
        const activity = await client.definition('DestinyActivityDefinition', activityHash);
        return { hash: activityHash, name: activity?.displayProperties?.name, power: activity?.activityLightLevel };
      }));
      return { milestoneHash: milestone.milestoneHash, startDate: milestone.startDate, endDate: milestone.endDate,
        name: definition?.displayProperties?.name, activities };
    }));
    return { milestones: results, nextOffset: args.offset + args.limit < milestones.length ? args.offset + args.limit : null };
  }));

  const getGear = handler({ membershipId, characterId: characterId.optional(),
      location: z.enum(['equipped', 'inventory', 'vault']).default('equipped'),
      slot: slotName.optional(),
      ...page }, (args) => respond(async () => {
    const reader = args.location === 'equipped' ? client : browse;
    const component = { vault: 102, inventory: 201, equipped: 205 }[args.location];
    const profile = await reader.profile<Profile>(await client.membership(args.membershipId),
      args.location === 'vault' && args.slot ? inventoryComponents : [200, component],'observe');
    if (args.characterId) requireCharacter(profile, args.characterId);
    if (args.location === 'vault' && args.slot) {
      const { rows, coverage } = await inventory(client, profile, { slot: args.slot, location: 'vault' });
      return { ...coverage, items: rows.slice(args.offset, args.offset + args.limit),
        nextOffset: args.offset + args.limit < rows.length ? args.offset + args.limit : null };
    }
    const charData = args.location === 'equipped' ? profile.characterEquipment?.data : profile.characterInventories?.data;
    if (args.location !== 'vault' && !args.characterId) throw new Error('A character ID is required for this location.');
    const items = args.location === 'vault' ? profile.profileInventory?.data?.items : charData?.[args.characterId!]?.items;
    if (!items) throw new Error('Bungie did not return the requested inventory.');
    const candidates = items.filter((item) => usableId(item.itemInstanceId) &&
      (args.location === 'vault' || !args.slot || gearSlots[item.bucketHash] === args.slot));
    const rows = await Promise.all(candidates.slice(args.offset, args.offset + args.limit).map((item) =>
      describeItem(client, item, args.location)));
    return {profileMintedAt:profile.responseMintedTimestamp, ...(args.location === 'equipped' && { observed: observation(profile, args.characterId!) }),
      items: args.slot ? rows.filter((row) => row.slot === args.slot) : rows,
      nextOffset: args.offset + args.limit < candidates.length ? args.offset + args.limit : null };
  }));

  const searchInventoryHandler = handler({ membershipId, characterId: characterId.optional(), ...filters,
      perk:textFilter, locked:z.boolean().optional(), inLoadout:z.boolean().optional(), duplicatesOnly:z.boolean().optional(),
      wishlistOnly:z.boolean().optional(), minStats:statTargets.optional(),
      limit: z.number().int().min(1).max(60).default(30), cursor: z.string().max(100).optional() }, (args) => respond(async () => {
    const member = await browse.membership(args.membershipId);
    const profile = await browse.profile<GearProfile>(member, [...inventoryComponents, ...(args.inLoadout!=null?[206]:[]),
      300,...(args.minStats?[304]:[]),...(args.perk || args.wishlistOnly?[305,310]:[])]);
    return searchInventory(browse, profile, args, member.membershipId);
  }));

  const getBuildInventory = handler({ membershipId, characterId, ...filters, location: z.enum(['equipped', 'inventory', 'vault']).optional(),
      offset: page.offset, limit: z.number().int().min(1).max(22).default(18) }, (args) => respond(async () => {
    const membership = await browse.membership(args.membershipId);
    const profile = await browse.profile<GearProfile>(membership, [...inventoryComponents, 300, 304]);
    return findBuildGear(browse, profile, args);
  }));

  const compareBuildsHandler = handler({ membershipId, characterId, subclass: textFilter.describe('Element or subclass name. Defaults to equipped.'),
      goal: z.string().trim().min(1).max(200).default('balanced'), activity: textFilter, retain: z.array(id).max(9).optional(),
      statGoals:z.object(armorGoals).strict().optional().describe('Optional whole-set stat targets. Preserves non-stat mods and plans verified stat mod changes.'),
      equippedOnly: z.boolean().default(false), artifactMods: z.boolean().default(true), armorMods: z.boolean().default(true), excludeSaved: z.boolean().default(false),
      avoidExotics: z.array(z.string().max(100)).max(30).optional(), limit: z.number().int().min(1).max(5).default(3) }, (args) => respond(async () => compareBuilds(browse, await browse.membership(args.membershipId), args)));

  const inspectBuildItem = handler({ membershipId, characterId: characterId.optional(), itemId: id, socketIndex: socketIndex.optional(),
      offset: page.offset, limit: z.number().int().min(1).max(20).default(16) }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const [item, profile] = await Promise.all([
      client.item<ItemDetails>(membership, args.itemId, [300, 304, 305, 307, 310]),
      client.profile<GearProfile>(membership, [200, 305]),
    ]);
    const base = item.item?.data;
    if (!base) throw new Error('Bungie did not return this item instance.');
    const definition = await client.definition(itemDefinition, base.itemHash);
    if (!definition) throw new Error('Bungie did not return the item definition.');
    const target = args.characterId ?? item.characterId ?? Object.values(profile.characters?.data ?? {})
      .find((character) => definition.classType === undefined || definition.classType === 3 || definition.classType === character.classType)?.characterId;
    if (!target) throw new Error('Choose a character to check its unlocked socket options.');
    requireCharacter(profile, target);
    return inspectItem(client, definition, item, profile, target, args);
  }));

  const getRecentLoot = handler({ membershipId, offset: page.offset, limit: page.limit,
      refresh: z.boolean().optional().describe('Defaults to true on the first page. Saves a Screeb-only inventory checkpoint for this player.') }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    return recentLoot(client, state, membership, { ...args, refresh: args.refresh ?? args.offset === 0 });
  }));

  const verifyBuild = handler({ membershipId, characterId, expected: expectedBuild }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [200, 205]);
    return checkEquipped(client, membership, profile, args.characterId, args.expected);
  }));

  const getLoadouts = handler({ membershipId, characterId, layout:z.enum(['elementRows']).optional(),inspectSlot:slotNumber.optional() }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(member, [200, 206]);
    requireCharacter(profile, args.characterId);
    const slots = profile.characterLoadouts?.data?.[args.characterId]?.loadouts;
    if (!slots) throw new Error('Bungie did not return loadout slots for this character.');
    const reserved = (await state.recentPlans?.() ?? []).filter(op => op.membershipId === member.membershipId &&
      op.selection.characterId === args.characterId && op.writes.save && op.expiresAt > Date.now());
    return Promise.all(slots.map(async (slot, index) => ({ slot: index + 1, empty: !occupied(slot),
      position:args.layout==='elementRows' ? elementPosition(index+1) : undefined,
      reserved: !occupied(slot) && reserved.some(op => op.selection.slot === index + 1),
      profileMintedAt: profile.responseMintedTimestamp,
      appearance: occupied(slot) ? describeStyle(slot) : undefined,
      ...(occupied(slot) && describeStyle(slot).name==='Alpha' && describeStyle(slot).icon==='Prismatic' &&
        {styleNote:'Saved as Alpha with a Prismatic icon. Offer to adjust the slot style for the name only. Do not replace the saved gear.'}),
      nameHash: slot.nameHash, name: occupied(slot) ? (await client.definition('DestinyLoadoutNameDefinition', slot.nameHash))?.name : undefined,
      itemIds: slot.items.map((item) => item.itemInstanceId).filter(usableId),
      savedSockets: args.inspectSlot===index+1?slot.items.filter(i=>usableId(i.itemInstanceId)).map(i=>({
        itemId:i.itemInstanceId,reported:!!i.plugItemHashes?.length,
        plugs:i.plugItemHashes?.filter(h=>h>0 && h!==0xffffffff).map(hash=>{
          const look=cosmetic(hash),other=catalogPlug(hash);
          return look??{hash,name:other?.name,kind:other?.type||other?.category};
        })
      })):undefined })));
  }));

  const getLoadoutPresets = handler({}, () => respond(async () => presetMenu(await client.loadoutPresets())));

  const verifyLoadoutHandler = handler({ membershipId, operationId: z.string().min(10).max(64) }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    const journal=await operation({...state,storePlan:async()=>{}},member,undefined,args.operationId);
    const {writes,selection}=journal.data;
    if(writes.save)return verifyLoadout(client,member,journal);
    const profile=await client.profile<GearProfile>(member,inventoryComponents);
    const itemId=selection.itemIds[0];
    if(selection.itemIds.length===1 && !selection.slot && !journal.data.gearPlan &&
        (writes['vault:'+itemId]||writes['transfer:'+itemId])){
      const row=listOwned(profile).get(itemId);
      const verified=writes['vault:'+itemId]?row?.location==='vault':
        row?.characterId===selection.characterId && ['inventory','equipped'].includes(row.location);
      return {operationId:journal.id,status:verified?'confirmed':'pending',itemId,location:row?.location};
    }
    const verification=await checkEquipped(client,member,profile,selection.characterId,selection);
    return {operationId:journal.id,status:verification.matches?'confirmed':'pending',verification};
  }));

  const optimizeArmorHandler = handler({ membershipId,characterId,...armorGoals,exotic:textFilter,retain:z.array(id).max(5).optional(),armorMods:z.boolean().default(true) }, (args)=>respond(async()=>optimizeArmor(browse,await client.membership(args.membershipId),args)));
  const evaluateLootHandler = handler({membershipId,itemId:id.optional(),name:textFilter,mode:z.enum(['pve','pvp']).optional(),...page}, (args)=>respond(async()=>evaluateLoot(browse,await client.membership(args.membershipId),args)));
  const auditLoadoutsHandler = handler({membershipId,characterId}, (args)=>respond(async()=>auditLoadouts(browse,await client.membership(args.membershipId),args.characterId)));
  const sample = review ? demoJournal : undefined;
  const getCollectionProgress = handler({...journalPage,kind:z.enum(['collection','catalyst','pattern']).default('collection'),query:textFilter,
      type:textFilter,rarity:textFilter,includeCompleted:z.boolean().default(false)}, (args)=>respond(async()=>readJournal(client,await client.membership(args.membershipId),args,sample)));
  const getTriumphProgress = handler({...journalPage,kind:z.enum(['title','triumph','seasonal']).default('title'),query:textFilter,
      expiringOnly:z.boolean().default(false).describe('Filter on expiration text. Defaults to triumphs when enabled.'),includeCompleted:z.boolean().default(false)}, (args)=>respond(async()=>readJournal(client,await client.membership(args.membershipId),args,sample)));
  const getQuestPath = handler({...journalPage,hash:hash.optional(),query:textFilter}, (args)=>respond(async()=>questPath(client,await client.membership(args.membershipId),args)));
  const getWeeklyOpportunities = handler({...journalPage,limit:z.number().int().min(1).max(5).default(5)}, (args)=>respond(async()=>weekly(client,await client.membership(args.membershipId),args,sample)));



  const customizeLoadout = handler({ membershipId, characterId, slot: slotNumber, appearance, preview: z.boolean().default(true) }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    await state.batch.checkIdle({membershipId:member.membershipId,characterId:args.characterId,slot:args.slot});
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot,
      appearance: args.appearance, itemIds: [], sockets: [], overwrite: false }, undefined, 'customize');
    return customize(client, member, journal, args.preview);
  }));

  const applyBuild = handler({ membershipId, characterId, ...artifactPolicy, planId: z.string().min(10).max(64).optional(),
      itemIds: z.array(id).min(1).max(10).optional(), replacements: z.array(z.object({ equippedId: id, replacementId: id })).max(2).optional(),
      sockets: z.array(socketChange).max(60).optional(), slot: slotNumber.optional(), firstEmpty: z.boolean().optional(),
      appearance: appearance.optional(), overwrite: z.boolean().optional(), preview: z.boolean().default(true) }, (args) => (args.preview ? respond : mutate)(async () => {
    const member = await client.membership(args.membershipId);
    const { characterId, planId, preview, itemIds, sockets, replacements, overwrite, firstEmpty } = args;
    if (planId && (args.activity || args.artifact || itemIds || sockets || replacements || args.slot || overwrite || firstEmpty || args.appearance))
      throw new Error('Send just the plan ID, character, membership and preview flag. Preview changes as a new build.');
    let slot = args.slot;
    if (firstEmpty) {
      if (!preview || slot || overwrite) throw new Error('Resolve the first empty slot in preview, then use that plan ID.');
      const profile = await client.profile<GearProfile>(member, [200, 206]);
      const recent = (await state.recentPlans?.() ?? []).filter(op => op.membershipId === member.membershipId &&
        op.selection.characterId === characterId && op.writes.save && op.expiresAt > Date.now());
      const index = profile.characterLoadouts?.data?.[characterId]?.loadouts.findIndex((row, i) =>
        !occupied(row) && !recent.some(op => op.selection.slot === i + 1));
      if (index === undefined || index < 0) return { status: 'blocked', reason: 'No available empty slot.' };
      slot = index + 1;
    }
    const selection = itemIds && { characterId, itemIds, sockets: sockets ?? [], slot, overwrite: overwrite ?? false,
      activity: args.activity, artifact: args.artifact, replacements, appearance: args.appearance };
    const storage = preview ? state.previews : {...state,
      getPlan:async(id:string)=>(await state.getPlan(id))??state.previews.getPlan(id)};
    const journal = await operation(storage, member, selection, planId, false, preview);
    if(!preview && (!planId || !journal.data.approvedForeground)) throw Error('A preview is required.');
    if (journal.data.batchId) throw new Error('Use batch controls for a queued build.');
    if (preview) journal.data.makeRoom=true;
    if (!preview && journal.data.selection.slot) await state.batch.checkIdle({membershipId:member.membershipId,characterId,slot:journal.data.selection.slot});
    if (journal.data.selection.characterId !== characterId) throw new Error('Plan belongs to a different character.');
    if(journal.data.completed && !journal.data.writes.save)
      return {status:'applied',planId:journal.id,alreadyCompleted:true};
    try {
      const result = await executeKit(client, member, { ...journal.data.selection, preview }, journal, !!planId);
      if(preview && result.status==='preview'){
        journal.data.approvedForeground=true;
        await journal.persist();
      }
      if (['saved', 'applied'].includes(result.status)) {
        journal.data.completed = true;
        await journal.persist();
      }
      return { ...result, vaulted:journal.data.automaticMoves?.filter(m=>journal.data.vaulted?.includes(m.itemId)), equips: journal.data.equips, planId: journal.id, expiresAt: journal.data.expiresAt, writes: journal.data.writes };
    } catch (error) {
      if (error instanceof PendingProfile) return {status:'waiting', planId:journal.id, writes:journal.data.writes,
        reason:error.message,freshness:error.details,retryAfterMs:2000};
      return { status: 'blocked', planId: journal.id, writes: journal.data.writes,
        reason: error instanceof Error ? error.message : 'Check current gear and slot before resuming.' };
    }
  }));

  const equipBuild = handler({ membershipId, characterId, itemIds: z.array(id).min(1).max(10), preview: z.boolean().default(true) }, (args) => mutate(async () => {
    return equipSelection(client,state,args);
  }));

  const setBuildSockets = handler({ membershipId, characterId, changes: z.array(socketChange).min(1).max(10), preview: z.boolean().default(true) }, (args) => mutate(async () => {
    return setSockets(client,state,args);
  }));

  const transferGear = handler({ membershipId, characterId, itemId: id, toVault: z.boolean(), makeRoom:z.boolean().optional().describe("When withdrawing for an equip request, set true to make room automatically.") }, (args) => mutate(async () => {
    return transferOne(client,state,args);
  }));

  const equipGear = handler({ membershipId, characterId, itemIds: z.array(id).min(1).max(12) }, (args) => mutate(async () => {
    return equipCarried(client,state,args);
  }));

  const equipLoadout = handler({ membershipId, characterId, slot: slotNumber }, (args) => mutate(async () => {
    return equipSlot(client,state,args);
  }));

  const saveLoadout = handler({ membershipId, characterId, slot: slotNumber, appearance: appearance.optional(),
      overwrite: z.boolean().default(false), expectedSubclass: textFilter, expected: expectedBuild.optional() }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    await state.batch.checkIdle({membershipId:member.membershipId,characterId:args.characterId,slot:args.slot});
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot, overwrite: args.overwrite,
      expectedSubclass: args.expectedSubclass, appearance: args.appearance,
      itemIds: args.expected?.itemIds ?? [], sockets: args.expected?.sockets ?? [] }, undefined, true);
    return saveBuild(client, member, args.characterId, args.slot, args.overwrite, args.expected, journal);
  }));
  return {
    proposals:state.proposals,
    getAccount,
    getCharacters,
    getNextSteps,
    getProgress,
    getRotation,
    getGear,
    searchInventory: searchInventoryHandler,
    getBuildInventory,
    compareBuilds: compareBuildsHandler,
    inspectBuildItem,
    getRecentLoot,
    verifyBuild,
    getLoadouts,
    getLoadoutPresets,
    verifyLoadout: verifyLoadoutHandler,
    optimizeArmor: optimizeArmorHandler,
    evaluateLoot: evaluateLootHandler,
    auditLoadouts: auditLoadoutsHandler,
    getCollectionProgress,
    getTriumphProgress,
    getQuestPath,
    getWeeklyOpportunities,
    customizeLoadout,
    applyBuild,
    equipBuild,
    setBuildSockets,
    transferGear,
    equipGear,
    equipLoadout,
    saveLoadout,
    ...registerDesign(browse,state), ...registerFashion(client,state,canWrite),
    ...registerQueue(client,state.batch,nativeTasks),
  };
}
