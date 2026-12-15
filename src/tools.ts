import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BungieClient } from './bungie.ts';
import { applyBuild, checkEquipped, equipBuild, findBuildGear, saveBuild, setBuildSockets, transfer } from './crafting.ts';
import {
  classes, gearSlots, inventoryComponents, itemDefinition, occupied, requireCharacter, requireLoadout, usableId,
  type GearProfile, type Item, type ItemDetails,
} from './inventory.ts';
import { recentLoot, type PlayerServices } from './loot.ts';
import { inspectItem } from './sockets.ts';
import { inventory, searchInventory } from './search.ts';
import { operation } from './operations.ts';
import { compareBuilds } from './compare.ts';
import { customize, describeStyle, presetMenu, verifyLoadout } from './loadouts.ts';
import { nextSteps, questPage, type Milestone, type Profile } from './progress.ts';

const id = z.string().regex(/^\d{1,20}$/).describe('A Destiny ID as a decimal string');
const membershipId = id.optional().describe('Destiny membership ID. Defaults to the Cross Save primary.');
const characterId = id.describe('Destiny character ID on this membership');
const slotNumber = z.number().int().min(1).max(30).describe('One-based in-game loadout slot');
const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(15).default(10) };
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const slotName = z.enum(['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item', 'subclass']);
const hash = z.number().int().min(1).max(0xffffffff);
const textFilter = z.string().trim().min(1).max(100).optional();
const appearance = z.object({ name: textFilter, color: textFilter, icon: textFilter })
  .describe('Bungie preset labels or decimal hashes as strings. For example name Void, color Purple, icon Void.');
const filters = {
  kind: z.enum(['weapon', 'armor', 'subclass']).optional(), slot: slotName.optional(), name: textFilter,
  element: textFilter.describe('Damage element such as Void'), rarity: textFilter.describe('For example Exotic'),
  ammo: textFilter.describe('Primary, Special or Heavy'), type: textFilter.describe('Item type such as Sword'),
  location: z.enum(['equipped', 'inventory', 'vault', 'postmaster']).optional(),
  minPower: z.number().int().min(1).max(100_000).optional(), itemHashes: z.array(hash).min(1).max(18).optional(),
};
const socketIndex = z.number().int().min(0).max(100);
const socketChange = z.object({ itemId: id, socketIndex, plugHash: hash });
const expectedBuild = z.object({ itemIds: z.array(id).max(9).optional(), sockets: z.array(socketChange).max(60).optional() });

function toolResult<T>(run: () => Promise<T>, review: boolean) {
  return run().then(
    (value) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) },
      ...(review ? [{ type: 'text' as const, text: 'Sandbox simulation. Sample data only. No live Destiny account is connected.' }] : [])] }),
    (error: unknown) => ({ content: [{ type: 'text' as const,
      text: error instanceof Error ? error.message : 'The Destiny request failed.' }], isError: true }),
  );
}

async function describeItem(client: BungieClient, item: Item, location: string) {
  const definition = await client.definition(itemDefinition, item.itemHash);
  return { name: definition?.displayProperties?.name, type: definition?.itemTypeDisplayName,
    itemHash: item.itemHash, itemId: item.itemInstanceId,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash], location };
}

export function createDestinyMcp(client: BungieClient, canWrite: boolean, state: PlayerServices, resource: string, review = false) {
  const respond = <T>(run: () => Promise<T>) => toolResult(run, review);
  const server = new McpServer({
    name: 'emotional-support-screeb', version: '0.5.0',
    icons: [{ src: new URL('/favicon.png', resource).href, mimeType: 'image/png', sizes: ['512x512'] }],
  }, {
    instructions: (review ? 'Reviewer sandbox. Label all results and changes as simulated, including the sample rotation. ' : '') +
      'Screeb provides personalized Destiny 2 progression, gear and loadout information. Explain where to go, why and prerequisites. Use account-wide counts for ownership. Partial results are lower bounds. Cite effects and flag unknowns. Resolve ambiguous choices. Loot timestamps indicate first observation. Gear changes require player approval, including explicit approval to replace an occupied slot or change another character. Accepted means Bungie acknowledged a write. Pending means uncertain. Neither is failure. Verify by operation ID without repeating the write. Never infer online status from stale data.',
  });
  const mutate = <T>(run: () => Promise<T>) => respond(() => state.serialize(async () => {
    await state.batch.checkIdle();
    return run();
  }));

  server.registerTool('get_account', {
    description: 'List Destiny memberships for the signed-in player and identify the Cross Save primary.',
    annotations: readOnly,
  }, () => respond(async () => {
    const account = await client.account();
    return { bungieName: account.bungieNetUser.displayName,
      primaryMembershipId: account.primaryMembershipId,
      memberships: account.destinyMemberships.map(({ membershipId, membershipType, displayName }) =>
        ({ membershipId, membershipType, displayName })) };
  }));

  server.registerTool('get_characters', {
    description: 'List the player’s characters, classes, power levels and last played dates.',
    inputSchema: { membershipId }, annotations: readOnly,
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
    annotations: readOnly,
  }, (args) => respond(() => nextSteps(client, args)));

  server.registerTool('get_progress', {
    description: 'Read the selected character’s tracked quest steps and objectives from Bungie.',
    inputSchema: { membershipId, characterId, ...page }, annotations: readOnly,
  }, (args) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, 201, 202, 301]);
    requireCharacter(profile, args.characterId);
    return questPage(client, profile, args);
  }));

  server.registerTool('get_rotation', {
    description: 'List current public milestones and activity rotation details reported by Bungie.',
    inputSchema: page, annotations: readOnly,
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
      ...page }, annotations: readOnly,
  }, (args) => respond(async () => {
    const component = { vault: 102, inventory: 201, equipped: 205 }[args.location];
    const profile = await client.profile<Profile>(await client.membership(args.membershipId),
      args.location === 'vault' && args.slot ? inventoryComponents : [200, component]);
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
    return { items: args.slot ? rows.filter((row) => row.slot === args.slot) : rows,
      nextOffset: args.offset + args.limit < candidates.length ? args.offset + args.limit : null };
  }));

  server.registerTool('search_inventory', {
    description: 'Answer ownership and count questions across all characters, vault and Postmaster. Filters before pagination. For Void exotic heavies use slot power, element Void, rarity Exotic. Omit minPower for ownership. Counts cover all matches even with moreMatches. If complete=false never claim none, only or best. Reuse identical filters with nextCursor for more copies.',
    inputSchema: { membershipId, characterId: characterId.optional(), ...filters,
      limit: z.number().int().min(1).max(60).default(30), cursor: z.string().max(100).optional() }, annotations: readOnly,
  }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(member, [...inventoryComponents, 300]);
    return searchInventory(client, profile, args, member.membershipId);
  }));

  server.registerTool('get_build_inventory', {
    description: 'Find class-compatible gear and compare copies and stats across all characters and vault. Filters run before pagination. Postmaster items are excluded. Check complete and totalDefinitions. Use nextOffset for more matches.',
    inputSchema: { membershipId, characterId, ...filters, location: z.enum(['equipped', 'inventory', 'vault']).optional(),
      offset: page.offset, limit: z.number().int().min(1).max(22).default(18) }, annotations: readOnly,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, 300, 304]);
    return findBuildGear(client, profile, args);
  }));

  server.registerTool('compare_builds', {
    description: 'Compare different owned exotic builds. Plans affordable armor mod changes by default. Use excludeSaved to try new exotic armor and avoidExotics for prior ideas. Preview the exact selection including sockets. Use equippedOnly for a play guide. Explain the loop from supplied effects. Ranking is heuristic. Check unknowns.',
    inputSchema: { membershipId, characterId, subclass: textFilter.describe('Element or subclass name. Defaults to equipped.'),
      goal: z.string().trim().min(1).max(200).default('balanced'), activity: textFilter, retain: z.array(id).max(9).optional(),
      equippedOnly: z.boolean().default(false), armorMods: z.boolean().default(true), excludeSaved: z.boolean().default(false),
      avoidExotics: z.array(z.string().max(100)).max(30).optional(), limit: z.number().int().min(1).max(5).default(3) },
    annotations: readOnly,
  }, (args) => respond(async () => compareBuilds(client, await client.membership(args.membershipId), args)));

  server.registerTool('inspect_build_item', {
    description: 'Read one owned gear instance, including named stats, active plugs, weapon perk rolls and socket indexes. Use socketIndex to page all candidate perks, armor mods or subclass abilities for that socket. canInsert=false means currently blocked by Bungie. Definition-only choices are unverified until Bungie accepts them.',
    inputSchema: { membershipId, characterId: characterId.optional(), itemId: id, socketIndex: socketIndex.optional(),
      offset: page.offset, limit: z.number().int().min(1).max(20).default(16) }, annotations: readOnly,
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
    annotations: write,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    return recentLoot(client, state, membership, { ...args, refresh: args.refresh ?? args.offset === 0 });
  }));

  server.registerTool('verify_build', {
    description: 'Compare expected items and socket plugs with a character’s equipped gear. Reports missing items, mismatches and inactive sockets.',
    inputSchema: { membershipId, characterId, expected: expectedBuild }, annotations: readOnly,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [200, 205]);
    return checkEquipped(client, membership, profile, args.characterId, args.expected);
  }));

  server.registerTool('get_loadouts', {
    description: 'List in-game slots with profile timestamp and appearance. Reserved slots can still appear empty during delayed updates. Do not reuse them.',
    inputSchema: { membershipId, characterId }, annotations: readOnly,
  }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(member, [200, 206]);
    requireCharacter(profile, args.characterId);
    const slots = profile.characterLoadouts?.data?.[args.characterId]?.loadouts;
    if (!slots) throw new Error('Bungie did not return loadout slots for this character.');
    const reserved = (await state.recentPlans?.() ?? []).filter(op => op.membershipId === member.membershipId &&
      op.selection.characterId === args.characterId && op.writes.save && op.expiresAt > Date.now());
    return Promise.all(slots.map(async (slot, index) => ({ slot: index + 1, empty: !occupied(slot),
      reserved: !occupied(slot) && reserved.some(op => op.selection.slot === index + 1),
      profileMintedAt: profile.responseMintedTimestamp,
      appearance: occupied(slot) ? describeStyle(slot) : undefined,
      nameHash: slot.nameHash, name: occupied(slot) ? (await client.definition('DestinyLoadoutNameDefinition', slot.nameHash))?.name : undefined,
      itemIds: slot.items.map((item) => item.itemInstanceId).filter(usableId) })));
  }));

  server.registerTool('get_loadout_presets', {
    description: 'List available in-game loadout names, icon aliases and color swatches. Only preset labels or their decimal hashes are supported.',
    annotations: readOnly,
  }, () => respond(async () => presetMenu(await client.loadoutPresets())));

  server.registerTool('verify_loadout', {
    description: 'Read the status of an accepted or pending snapshot or customization using its operationId. Never repeats the write. Confirm only after matching readback. Wait before rechecking stale data.',
    inputSchema: { membershipId, operationId: z.string().min(10).max(64) }, annotations: readOnly,
  }, (args) => respond(async () => {
    const member = await client.membership(args.membershipId);
    return verifyLoadout(client, member, await operation(state, member, undefined, args.operationId));
  }));

  if (!canWrite) return server;

  server.registerTool('preview_build_queue', {
    description: 'Prepare one to ten loadouts for one character in order. Include the full item IDs and socket choices including mods for each build. Omit slots for distinct empty slots. Only specify overwrite on a particular approved destination. Previews transfers, shared sockets and styles without changing game state. Show the complete collection for player approval before starting a background run.',
    inputSchema: { membershipId, characterId, builds: z.array(z.object({
      characterId: characterId.optional(), label: textFilter, itemIds: z.array(id).min(1).max(9),
      sockets: z.array(socketChange).max(60).default([]), appearance: appearance.optional(),
      slot: slotNumber.optional(), overwrite: z.boolean().default(false),
    }).strict()).min(1).max(10) }, annotations: write,
  }, (args) => respond(async () => {
    if (args.builds.some(b => b.characterId && b.characterId !== args.characterId)) throw new Error('Choose one character per collection.');
    return state.batch.preview(await client.membership(args.membershipId), args.characterId, args.builds);
  }));

  server.registerTool('control_build_queue', {
    description: 'Start the exact previewed batch by ID only after the player approves every change, slot and overwrite. Runs in the background. Pause, resume or cancel by ID. Stops between writes. Already completed changes remain. Do not resend builds or run other gear changes concurrently.',
    inputSchema: { batchId: z.string().uuid(), action: z.enum(['start', 'pause', 'resume', 'cancel']) }, annotations: write,
  }, args => respond(() => state.batch.control(args.batchId, args.action)));

  server.registerTool('get_build_queue', {
    description: 'Read background loadout progress, confirmed slots, outstanding writes, errors and timing measurements in milliseconds. Omit batchId for this connection’s latest run. Progress is automatic. Avoid polling more often than every 15 seconds.',
    inputSchema: { batchId: z.string().uuid().optional() }, annotations: readOnly,
  }, args => respond(() => state.batch.status(args.batchId)));

  server.registerTool('customize_loadout', {
    description: 'Rename or restyle an existing slot using Bungie presets without changing gear. Omitted fields are preserved. Preview first and set preview=false only after approval.',
    inputSchema: { membershipId, characterId, slot: slotNumber, appearance, preview: z.boolean().default(true) }, annotations: write,
  }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot,
      appearance: args.appearance, itemIds: [], sockets: [], overwrite: false }, undefined, 'customize');
    return customize(client, member, journal, args.preview);
  }));

  server.registerTool('apply_build', {
    description: 'Preview exact gear, ordered socket changes, optional source replacements and save slot. Use firstEmpty for the first free slot. After player approval send only characterId, planId, preview=false and same membership. Resume continue with that ID. Stop on blocked. Replacements require explicit approval and a carried replacement on the source. Confirm overwrites separately.',
    inputSchema: { membershipId, characterId, planId: z.string().min(10).max(64).optional(),
      itemIds: z.array(id).min(1).max(9).optional(), replacements: z.array(z.object({ equippedId: id, replacementId: id })).max(2).optional(),
      sockets: z.array(socketChange).max(60).optional(), slot: slotNumber.optional(), firstEmpty: z.boolean().optional(),
      appearance: appearance.optional(), overwrite: z.boolean().optional(), preview: z.boolean().default(true) }, annotations: write,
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
      return { ...result, planId: journal.id, expiresAt: journal.data.expiresAt, writes: journal.data.writes };
    } catch (error) {
      return { status: 'blocked', planId: journal.id, writes: journal.data.writes,
        reason: error instanceof Error ? error.message : 'Check current gear and slot before resuming.' };
    }
  }));

  server.registerTool('equip_build', {
    description: 'Move selected owned gear through the vault as needed and equip it on the chosen character. Preview first to catch missing items, class or exotic conflicts, and gear equipped on another character. Set preview=false to apply an approved build. Reports partial progress if Bungie declines an action.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(9), preview: z.boolean().default(true) },
    annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    return equipBuild(client, membership, args.characterId, args.itemIds, args.preview);
  }));

  server.registerTool('set_build_sockets', {
    description: 'Preview up to 10 changes to rolled weapon perks, armor mods or subclass options using owned item IDs, socket indexes and plug hashes. Set preview=false to apply approved changes in order through Bungie’s free socket action. Prerequisite aspects must precede dependent fragments. A failed write stops the batch and returns what was applied.',
    inputSchema: { membershipId, characterId, changes: z.array(socketChange).min(1).max(10), preview: z.boolean().default(true) },
    annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    return setBuildSockets(client, membership, args.characterId, args.changes, args.preview);
  }));

  server.registerTool('transfer_gear', {
    description: 'Move one unequipped item from the vault to the chosen character or from that character to the vault.',
    inputSchema: { membershipId, characterId, itemId: id, toVault: z.boolean() }, annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, args.toVault ? 201 : 102]);
    requireCharacter(profile, args.characterId);
    const items = args.toVault ? profile.characterInventories?.data?.[args.characterId]?.items : profile.profileInventory?.data?.items;
    const item = items?.find((item) => item.itemInstanceId === args.itemId);
    if (!item) throw new Error('The requested item is not in the source inventory.');
    await transfer(client, membership, { itemHash: item.itemHash, itemInstanceId: args.itemId }, args.characterId, args.toVault);
    return { itemId: args.itemId, transferredTo: args.toVault ? 'vault' : args.characterId };
  }));

  server.registerTool('equip_gear', {
    description: 'Equip items already on the selected character. Reports each item’s equip status and any items already equipped.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(12) }, annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, 201, 205]);
    requireCharacter(profile, args.characterId);
    const equipped = new Set((profile.characterEquipment?.data?.[args.characterId]?.items ?? []).map((item) => item.itemInstanceId));
    const inventory = new Set((profile.characterInventories?.data?.[args.characterId]?.items ?? []).map((item) => item.itemInstanceId));
    const requested = [...new Set(args.itemIds)].filter((id) => !equipped.has(id));
    const missing = requested.filter((id) => !inventory.has(id));
    if (missing.length) throw new Error(`Transfer these items to this character first: ${missing.join(', ')}.`);
    if (!requested.length) return { alreadyEquipped: args.itemIds };
    const result = await client.request<{ equipResults: { itemInstanceId: string; equipStatus: number }[] }>(
      '/Destiny2/Actions/Items/EquipItems/', { itemIds: requested, characterId: args.characterId,
        membershipType: membership.membershipType });
    const results = requested.map((itemId) => ({ itemId,
      status: result.equipResults?.find((item) => item.itemInstanceId === itemId)?.equipStatus ?? null }));
    return { success: results.every((item) => item.status === 1), results,
      alreadyEquipped: args.itemIds.filter((id) => equipped.has(id)) };
  }));

  server.registerTool('equip_loadout', {
    description: 'Equip an existing in-game loadout. The character must be in orbit, in a social space, or offline.',
    inputSchema: { membershipId, characterId, slot: slotNumber }, annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, 206]);
    if (!occupied(requireLoadout(profile, args.characterId, args.slot))) throw new Error('That loadout slot is empty.');
    await client.request('/Destiny2/Actions/Loadouts/EquipLoadout/', {
      characterId: args.characterId, membershipType: membership.membershipType, loadoutIndex: args.slot - 1,
    });
    return { equippedSlot: args.slot, characterId: args.characterId };
  }));

  server.registerTool('save_loadout', {
    description: 'Snapshot current gear. For a named build pass expectedSubclass (element or subclass) and expected item IDs and sockets. Omit appearance to match subclass and avoid duplicate names. Overwrite only with explicit approval. Accepted or pending means check operationId later without repeating the write.',
    inputSchema: { membershipId, characterId, slot: slotNumber, appearance: appearance.optional(),
      overwrite: z.boolean().default(false), expectedSubclass: textFilter, expected: expectedBuild.optional() }, annotations: write,
  }, (args) => mutate(async () => {
    const member = await client.membership(args.membershipId);
    const journal = await operation(state, member, { characterId: args.characterId, slot: args.slot, overwrite: args.overwrite,
      expectedSubclass: args.expectedSubclass, appearance: args.appearance,
      itemIds: args.expected?.itemIds ?? [], sockets: args.expected?.sockets ?? [] }, undefined, true);
    return saveBuild(client, member, args.characterId, args.slot, args.overwrite, args.expected, journal);
  }));
  return server;
}
