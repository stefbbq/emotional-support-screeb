import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PendingProfile, type BungieClient } from '../../domain/game.ts';
import { applyBuild } from '../../application/execution/crafting.ts';
import { checkEquipped, saveBuild } from '../../application/execution/save.ts';
import { transferOne, equipCarried, equipSlot, setSockets, equipSelection } from '../../application/execution/direct.ts';
import { findBuildGear } from '../../application/planning/build-gear.ts';
import {
  classes, gearSlots, inventoryComponents, itemDefinition, occupied, requireCharacter, usableId,
  type GearProfile, type Item, type ItemDetails,
} from '../../domain/inventory/inventory.ts';
import { recentLoot, type LootStore } from '../../application/loot/loot.ts';
import type { OperationStorage } from '../../application/execution/operations.ts';
import type { BatchTools } from '../../application/queue/batch.ts';
export type ToolContext = LootStore & OperationStorage & {batch: BatchTools};
import { inspectItem } from '../../application/planning/sockets.ts';
import { inventory, searchInventory } from '../../application/planning/search.ts';
import { observation } from '../../application/execution/equipment.ts';
import { operation } from '../../application/execution/operations.ts';
import { compareBuilds } from '../../application/planning/compare.ts';
import { customize, describeStyle, elementPosition, presetMenu, verifyLoadout } from '../../application/execution/loadouts.ts';
import { nextSteps, questPage, type Milestone, type Profile } from '../../application/progression/progress.ts';
import { readJournal, questPath, weekly } from '../../application/progression/journey.ts';
import { evaluateLoot, auditLoadouts } from '../../application/planning/assessment.ts';
import { optimizeArmor } from '../../application/planning/optimizer.ts';
import { demoJournal } from '../../infrastructure/bungie/review-data.ts';

import { id, membershipId, characterId, slotNumber, page, readOnly, write, slotName, hash, textFilter, statTargets, armorGoals, journalPage, appearance, filters, socketIndex, socketChange, expectedBuild } from './schemas.ts';

import { registerQueue } from './queue.ts';
import { toolResult } from './result.ts';

async function describeItem(client: BungieClient, item: Item, location: string) {
  const definition = await client.definition(itemDefinition, item.itemHash);
  return { name: definition?.displayProperties?.name, type: definition?.itemTypeDisplayName,
    itemHash: item.itemHash, itemId: item.itemInstanceId,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash], location };
}

export function createDestinyMcp(client: BungieClient, canWrite: boolean, state: ToolContext, resource: string, review = false, nativeTasks = false, browse = client) {
  const respond = <T>(run: () => Promise<T>) => toolResult(run, review);
  const server = new McpServer({
    name: 'emotional-support-screeb', version: '0.8.3',
    icons: [{ src: new URL('/favicon.png', resource).href, mimeType: 'image/png', sizes: ['512x512'] }],
  }, {
    instructions: (review ? 'Reviewer sandbox. Label all results and changes as simulated, including the sample rotation. ' : '') +
      'Screeb provides personalized Destiny 2 progression, gear and loadout information. Explain where to go, why and prerequisites. Use account-wide counts for ownership. Partial results are lower bounds. Cite effects and flag unknowns. Resolve ambiguous choices. Distinguish Collections from ownership. Treat wishlist matches as advice, unverified overlaps as possibilities, and unavailable categories as unknown. Check stat gaps, armor generation and per-piece energy. Explain restrictions and free alternatives first. Never silently drop requested mods. Upgrades require the player to spend in game and preview again. Loot timestamps indicate first observation. Gear changes require player approval, including explicit approval to replace an occupied slot or change another character. Accepted means Bungie acknowledged a write. Pending means uncertain. Neither is failure. Verify by operation ID without repeating the write. Never infer online status from stale data. Skip reserved slots. For a save with mods, prefer the background queue even for one build. Get approval for all changes and destinations before starting. Report the final queue outcome, confirmed slots and any unverified changes. If the queue returns running with monitoring arguments, continue read-only monitoring until a final status unless the player requested detached execution. Never promise a later chat message on an unsupported client. Do not use shell sleeps or send concurrent gear changes. Resume direct continue results with the same ID and respect retryAfterMs. When paused or blocked, use outcome.message and decision.question. Lead with saved slots and the issue in plain language. When decision.vaultApproval is present, show the exact proposed moves and offer to move and continue or leave paused. Use the provided control arguments only after explicit approval. Otherwise offer to retry or leave paused. Explain skip and revise if needed. Dismissing a prompt, asking a question or expressing frustration never authorizes cancellation. Cancel only on a clear request to abandon the collection. Use the revision and reapprove any changes. Use the reported gear type and trait conditions. Never infer ownership from shortlisted builds.',
  });
  const mutate = <T>(run: () => Promise<T>) => respond(() => state.serialize(async () => {
    await state.batch.checkIdle();
    return run();
  }));

  server.registerTool('get_account', {
    description: 'List Destiny memberships for the signed-in player and identify the Cross Save primary.',
    annotations: { ...readOnly, title: 'View Destiny memberships' },
  }, () => respond(async () => {
    const account = await client.account();
    return { bungieName: account.bungieNetUser.displayName,
      primaryMembershipId: account.primaryMembershipId,
      memberships: account.destinyMemberships.map(({ membershipId, membershipType, displayName }) =>
        ({ membershipId, membershipType, displayName })) };
  }));

  server.registerTool('get_characters', {
    description: 'List the player’s characters, classes, power levels and last played dates.',
    inputSchema: { membershipId }, annotations: { ...readOnly, title: 'List characters' },
  }, ({ membershipId }) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(membershipId), [200]);
    return Object.values(profile.characters?.data ?? {}).map(({ characterId, classType, light, dateLastPlayed }) =>
      ({ characterId, classType, className: classes[classType], light, dateLastPlayed }));
  }));

  server.registerTool('get_next_steps', {
    description: 'Plan what to do next in Destiny 2. Returns ranked actions, active quest steps, and Guardian Rank requirements with remaining counts. Focus rank covers ranking up, unlocks covers Prismatic adventures and quest rewards, and aspects covers Prismatic aspects. Defaults to the most recently played character. Accepts className even if Prismatic is unequipped.',
    inputSchema: { membershipId, characterId: characterId.optional(),
      className: z.enum(['Warlock', 'Hunter', 'Titan']).optional(),
      focus: z.enum(['overview', 'rank', 'unlocks', 'aspects']).default('overview') },
    annotations: { ...readOnly, title: 'Plan your next activity' },
  }, (args) => respond(() => nextSteps(client, args)));

  server.registerTool('get_progress', {
    description: 'Read the selected character’s tracked quest steps and objectives from Bungie.',
    inputSchema: { membershipId, characterId, ...page }, annotations: { ...readOnly, title: 'Check quest progress' },
  }, (args) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, 201, 202, 301]);
    requireCharacter(profile, args.characterId);
    return questPage(client, profile, args);
  }));

  server.registerTool('get_rotation', {
    description: 'List current public milestones and activity rotation details reported by Bungie.',
    inputSchema: page, annotations: { ...readOnly, title: 'Check activity rotations' },
  }, (args) => respond(async () => {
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

  server.registerTool('get_gear', {
    description: 'List equipped gear, character inventory, or vault gear by slot. Results include instance IDs for equip and transfer.',
    inputSchema: { membershipId, characterId: characterId.optional(),
      location: z.enum(['equipped', 'inventory', 'vault']).default('equipped'),
      slot: slotName.optional(),
      ...page }, annotations: { ...readOnly, title: 'List gear by slot' },
  }, (args) => respond(async () => {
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

  server.registerTool('search_inventory', {
    description: 'Search characters, vault and Postmaster before paging. Filters include active or selectable perks, wishlist matches, locks, saved slots, duplicate definitions and displayed armor stats. Counts include low Power unless filtered. Partial results are lower bounds.',
    inputSchema: { membershipId, characterId: characterId.optional(), ...filters,
      perk:textFilter, locked:z.boolean().optional(), inLoadout:z.boolean().optional(), duplicatesOnly:z.boolean().optional(),
      wishlistOnly:z.boolean().optional(), minStats:statTargets.optional(),
      limit: z.number().int().min(1).max(60).default(30), cursor: z.string().max(100).optional() }, annotations: { ...readOnly, title: 'Search owned gear' },
  }, (args) => respond(async () => {
    const member = await browse.membership(args.membershipId);
    const profile = await browse.profile<GearProfile>(member, [...inventoryComponents, ...(args.inLoadout!=null?[206]:[]),
      300,...(args.minStats?[304]:[]),...(args.perk || args.wishlistOnly?[305,310]:[])]);
    return searchInventory(browse, profile, args, member.membershipId);
  }));

  server.registerTool('get_build_inventory', {
    description: 'Find class-compatible gear, copies and stats across all characters and the vault. Excludes Postmaster items. Returns completeness, definition counts and a nextOffset for additional matches.',
    inputSchema: { membershipId, characterId, ...filters, location: z.enum(['equipped', 'inventory', 'vault']).optional(),
      offset: page.offset, limit: z.number().int().min(1).max(22).default(18) }, annotations: { ...readOnly, title: 'Compare class gear' },
  }, (args) => respond(async () => {
    const membership = await browse.membership(args.membershipId);
    const profile = await browse.profile<GearProfile>(membership, [...inventoryComponents, 300, 304]);
    return findBuildGear(browse, profile, args);
  }));

  server.registerTool('compare_builds', {
    description: 'Compare owned exotic builds on one subclass with affordable armor mods. Include PvP or Crucible in the goal for competitive scoring and mods. Shortlists omit other owned items. excludeSaved and avoidExotics filter prior choices. equippedOnly analyzes live gear. Results include estimated rankings, effects, unknowns and socket selections.',
    inputSchema: { membershipId, characterId, subclass: textFilter.describe('Element or subclass name. Defaults to equipped.'),
      goal: z.string().trim().min(1).max(200).default('balanced'), activity: textFilter, retain: z.array(id).max(9).optional(),
      statGoals:z.object(armorGoals).strict().optional().describe('Optional whole-set stat targets. Preserves non-stat mods and plans verified stat mod changes.'),
      equippedOnly: z.boolean().default(false), armorMods: z.boolean().default(true), excludeSaved: z.boolean().default(false),
      avoidExotics: z.array(z.string().max(100)).max(30).optional(), limit: z.number().int().min(1).max(5).default(3) },
    annotations: { ...readOnly, title: 'Compare builds' },
  }, (args) => respond(async () => compareBuilds(browse, await browse.membership(args.membershipId), args)));

  server.registerTool('inspect_build_item', {
    description: 'Read one owned item’s stats, plugs, perk rolls and socket indexes. socketIndex selects candidate perks, mods or abilities for a socket. canInsert=false indicates a block. Definition-only choices are unverified.',
    inputSchema: { membershipId, characterId: characterId.optional(), itemId: id, socketIndex: socketIndex.optional(),
      offset: page.offset, limit: z.number().int().min(1).max(20).default(16) }, annotations: { ...readOnly, title: 'Inspect gear and sockets' },
  }, (args) => respond(async () => {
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

  server.registerTool('get_recent_loot', {
    description: 'Find Postmaster gear and recently observed items, with duplicate counts. The first page saves a private inventory checkpoint by default. The first refresh establishes a baseline. Set refresh=false to read without saving. Later pages default to refresh=false.',
    inputSchema: { membershipId, offset: page.offset, limit: page.limit,
      refresh: z.boolean().optional().describe('Defaults to true on the first page. Saves a Screeb-only inventory checkpoint for this player.') },
    annotations: { ...write, title: 'Check recent loot and update history' },
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    return recentLoot(client, state, membership, { ...args, refresh: args.refresh ?? args.offset === 0 });
  }));

  server.registerTool('verify_build', {
    description: 'Compare expected items and socket plugs with a character’s equipped gear. Reports missing items, mismatches and inactive sockets.',
    inputSchema: { membershipId, characterId, expected: expectedBuild }, annotations: { ...readOnly, title: 'Verify equipped gear' },
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [200, 205]);
    return checkEquipped(client, membership, profile, args.characterId, args.expected);
  }));

  server.registerTool('get_loadouts', {
    description: 'List in-game slots, timestamps and appearance. Reserved slots are unavailable. Optional elementRows labels positions in four columns, with Solar, Arc, Void, Stasis and Strand rows. These labels describe intended roles only.',
    inputSchema: { membershipId, characterId, layout:z.enum(['elementRows']).optional() }, annotations: { ...readOnly, title: 'List loadout slots' },
  }, (args) => respond(async () => {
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
        {styleNote:'Saved as Alpha with a Prismatic icon. Offer to preview customize_loadout for the name only. Do not replace the saved gear.'}),
      nameHash: slot.nameHash, name: occupied(slot) ? (await client.definition('DestinyLoadoutNameDefinition', slot.nameHash))?.name : undefined,
      itemIds: slot.items.map((item) => item.itemInstanceId).filter(usableId) })));
  }));

  server.registerTool('get_loadout_presets', {
    description: 'List available in-game loadout names, icon aliases and color swatches. Only preset labels or their decimal hashes are supported.',
    annotations: { ...readOnly, title: 'List loadout styles' },
  }, () => respond(async () => presetMenu(await client.loadoutPresets())));

  server.registerTool('verify_loadout', {
    description: 'Check a snapshot or customization by operationId without repeating the write. Matching readback confirms it. Stale data may require a later check.',
    inputSchema: { membershipId, operationId: z.string().min(10).max(64) }, annotations: { ...readOnly, title: 'Verify a saved loadout' },
  }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    return verifyLoadout(client, member, await operation(state, member, undefined, args.operationId));
  }));

  server.registerTool('optimize_armor', {
    description:'Compare complete owned armor sets for the current subclass. Scores stat minimums, priorities, a named exotic or set, retained items and verified stat mod swaps. Reports deficits and search limits. No upgrades or writes.',
    inputSchema:{ membershipId,characterId,...armorGoals,exotic:textFilter,retain:z.array(id).max(5).optional(),armorMods:z.boolean().default(true) },
    annotations:{...readOnly,title:'Optimize an armor set'},
  }, (args)=>respond(async()=>optimizeArmor(browse,await client.membership(args.membershipId),args)));
  server.registerTool('evaluate_loot', {
    description:'Compare owned copies by itemId or name. Shows active and selectable perks, community wishlist matches, Power, protected gear and saved slots. Verdicts are advisory and never dismantle items.',
    inputSchema:{membershipId,itemId:id.optional(),name:textFilter,mode:z.enum(['pve','pvp']).optional(),...page},
    annotations:{...readOnly,title:'Evaluate loot and duplicates'},
  }, (args)=>respond(async()=>evaluateLoot(browse,await client.membership(args.membershipId),args)));
  server.registerTool('audit_loadouts', {
    description:'Check saved loadouts on one character for missing items, shared gear, blocked transfers, known mod costs, exotic requirements and armor alternatives. Does not equip or change a slot.',
    inputSchema:{membershipId,characterId},annotations:{...readOnly,title:'Audit saved loadouts'},
  }, (args)=>respond(async()=>auditLoadouts(browse,await client.membership(args.membershipId),args.characterId)));
  const sample = review ? demoJournal : undefined;
  server.registerTool('get_collection_progress', {
    description:'Find missing collection items, incomplete exotic catalysts or crafting patterns. Includes acquisition source text where reported. Collection unlocks are distinct from current ownership.',
    inputSchema:{...journalPage,kind:z.enum(['collection','catalyst','pattern']).default('collection'),query:textFilter,
      type:textFilter,rarity:textFilter,includeCompleted:z.boolean().default(false)},
    annotations:{...readOnly,title:'Check Collections and catalysts'},
  }, (args)=>respond(async()=>readJournal(client,await client.membership(args.membershipId),args,sample)));
  server.registerTool('get_triumph_progress', {
    description:'Find closest active titles by remaining requirements, individual triumphs or seasonal challenges. Query by title or seal for details. Reports claims, hidden or missing coverage and expiration text.',
    inputSchema:{...journalPage,kind:z.enum(['title','triumph','seasonal']).default('title'),query:textFilter,
      expiringOnly:z.boolean().default(false).describe('Filter on expiration text. Defaults to triumphs when enabled.'),includeCompleted:z.boolean().default(false)},
    annotations:{...readOnly,title:'Find titles and triumphs'},
  }, (args)=>respond(async()=>readJournal(client,await client.membership(args.membershipId),args,sample)));
  server.registerTool('get_quest_path', {
    description:'Look up a Destiny quest by name or step hash. Returns the ordered steps, prerequisites in that sequence, current counts and remaining steps when known. Without a filter lists active steps.',
    inputSchema:{...journalPage,hash:hash.optional(),query:textFilter},annotations:{...readOnly,title:'Trace a quest chain'},
  }, (args)=>respond(async()=>questPath(client,await client.membership(args.membershipId),args)));
  server.registerTool('get_weekly_opportunities', {
    description:'Check current character milestones, unclaimed rewards, deadlines, seasonal challenges and possible overlaps with active quests or rank objectives. Separates personal progress from the public rotation.',
    inputSchema:{...journalPage,limit:z.number().int().min(1).max(5).default(5)},annotations:{...readOnly,title:'Plan around the weekly reset'},
  }, (args)=>respond(async()=>weekly(client,await client.membership(args.membershipId),args,sample)));

  if (!canWrite) return server;

  registerQueue(server,client,state.batch,review,nativeTasks);

  server.registerTool('customize_loadout', {
    description: 'Preview changes to a saved loadout’s name, icon or color without changing gear. With preview=false, applies approved Bungie presets and preserves omitted fields.',
    inputSchema: { membershipId, characterId, slot: slotNumber, appearance, preview: z.boolean().default(true) }, annotations: { ...write, title: 'Customize a loadout' },
  }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot,
      appearance: args.appearance, itemIds: [], sockets: [], overwrite: false }, undefined, 'customize');
    return customize(client, member, journal, args.preview);
  }));

  server.registerTool('apply_build', {
    description: 'Direct foreground preview and application. For a save with multiple mods prefer a background collection of one. Continue a waiting plan using the same ID after retryAfterMs. Stop on blocked. firstEmpty selects a free slot. Execution and continuation require preview=false, the approved planId, characterId and same membership. Replacements require carried substitutes and explicit approval. Overwrites require separate approval.',
    inputSchema: { membershipId, characterId, planId: z.string().min(10).max(64).optional(),
      itemIds: z.array(id).min(1).max(9).optional(), replacements: z.array(z.object({ equippedId: id, replacementId: id })).max(2).optional(),
      sockets: z.array(socketChange).max(60).optional(), slot: slotNumber.optional(), firstEmpty: z.boolean().optional(),
      appearance: appearance.optional(), overwrite: z.boolean().optional(), preview: z.boolean().default(true) }, annotations: { ...write, title: 'Preview or apply a build' },
  }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    const { characterId, planId, preview, itemIds, sockets, replacements, overwrite, firstEmpty } = args;
    if (planId && (itemIds || sockets || replacements || args.slot || overwrite || firstEmpty || args.appearance))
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
      replacements, appearance: args.appearance };
    const journal = await operation(state, member, selection, planId, false, preview);
    if (journal.data.batchId) throw new Error('Use batch controls for a queued build.');
    if (journal.data.selection.characterId !== characterId) throw new Error('Plan belongs to a different character.');
    if (journal.data.completed && !planId) return { status: 'blocked', reason: 'Already completed. Preview again to make another change.' };
    try {
      const result = await applyBuild(client, member, { ...journal.data.selection, preview }, journal, !!planId);
      if (['saved', 'applied'].includes(result.status)) {
        journal.data.completed = true;
        await journal.persist();
      }
      return { ...result, equips: journal.data.equips, planId: journal.id, expiresAt: journal.data.expiresAt, writes: journal.data.writes };
    } catch (error) {
      if (error instanceof PendingProfile) return {status:'waiting', planId:journal.id, writes:journal.data.writes,
        reason:error.message,freshness:error.details,retryAfterMs:2000};
      return { status: 'blocked', planId: journal.id, writes: journal.data.writes,
        reason: error instanceof Error ? error.message : 'Check current gear and slot before resuming.' };
    }
  }));

  server.registerTool('equip_build', {
    description: 'Preview class, exotic and availability conflicts. With preview=false, transfers and equips an approved build through the vault as needed. Reports partial progress if Bungie declines an action.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(9), preview: z.boolean().default(true) },
    annotations: { ...write, title: 'Preview or equip a build' },
  }, (args) => mutate(async () => {
    return equipSelection(client,state,args);
  }));

  server.registerTool('set_build_sockets', {
    description: 'Preview up to 10 changes to perks, armor mods or subclass options using item IDs, socket indexes and plug hashes. With preview=false, applies approved changes in order through Bungie’s free socket action. Prerequisite aspects precede dependent fragments. A failed write stops the batch and returns partial progress.',
    inputSchema: { membershipId, characterId, changes: z.array(socketChange).min(1).max(10), preview: z.boolean().default(true) },
    annotations: { ...write, title: 'Preview or change perks and mods' },
  }, (args) => mutate(async () => {
    return setSockets(client,state,args);
  }));

  server.registerTool('transfer_gear', {
    description: 'Move one unequipped item from the vault to the chosen character or from that character to the vault.',
    inputSchema: { membershipId, characterId, itemId: id, toVault: z.boolean() }, annotations: { ...write, title: 'Transfer an item' },
  }, (args) => mutate(async () => {
    return transferOne(client,state,args);
  }));

  server.registerTool('equip_gear', {
    description: 'Equip items already on the selected character. Reports each item’s equip status and any items already equipped.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(12) }, annotations: { ...write, title: 'Equip items' },
  }, (args) => mutate(async () => {
    return equipCarried(client,state,args);
  }));

  server.registerTool('equip_loadout', {
    description: 'Equip an existing in-game loadout. The character must be in orbit, in a social space, or offline.',
    inputSchema: { membershipId, characterId, slot: slotNumber }, annotations: { ...write, title: 'Equip a saved loadout' },
  }, (args) => mutate(async () => {
    return equipSlot(client,state,args);
  }));

  server.registerTool('save_loadout', {
    description: 'Snapshot equipped gear. expectedSubclass, item IDs and sockets guard against saving the wrong build. Automatic styling follows the subclass, including on overwrite. Set appearance.preserve to keep old presets. Overwrites require explicit approval. Accepted or pending results include an operationId for later verification without resubmission.',
    inputSchema: { membershipId, characterId, slot: slotNumber, appearance: appearance.optional(),
      overwrite: z.boolean().default(false), expectedSubclass: textFilter, expected: expectedBuild.optional() }, annotations: { ...write, title: 'Save equipped gear to a loadout' },
  }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot, overwrite: args.overwrite,
      expectedSubclass: args.expectedSubclass, appearance: args.appearance,
      itemIds: args.expected?.itemIds ?? [], sockets: args.expected?.sockets ?? [] }, undefined, true);
    return saveBuild(client, member, args.characterId, args.slot, args.overwrite, args.expected, journal);
  }));
  return server;
}
