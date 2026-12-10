import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BungieClient } from './bungie.ts';
import { checkEquipped, equipBuild, findBuildGear, setBuildSockets, transfer } from './crafting.ts';
import {
  classes, gearSlots, inventoryComponents, itemDefinition, occupied, requireCharacter, requireLoadout, usableId,
  type Component, type GearComponents, type GearProfile, type Item, type ItemDetails,
} from './inventory.ts';
import { recentLoot, type PlayerServices } from './loot.ts';
import { inspectItem } from './sockets.ts';

const id = z.string().regex(/^\d{1,20}$/).describe('A Destiny ID as a decimal string');
const membershipId = id.optional().describe('Use the Cross Save primary by default. See get_account.');
const characterId = id.describe('Character ID from get_characters');
const slotNumber = z.number().int().min(1).max(30).describe('One-based in-game loadout slot');
const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(15).default(10) };
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const slotName = z.enum(['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item', 'subclass']);
const hash = z.number().int().min(1).max(0xffffffff);
const socketIndex = z.number().int().min(0).max(100);
const socketChange = z.object({ itemId: id, socketIndex, plugHash: hash });
const expectedBuild = z.object({ itemIds: z.array(id).max(9).optional(), sockets: z.array(socketChange).max(60).optional() });

interface Objective { objectiveHash: number; progress?: number; completionValue: number; complete: boolean }
interface Quest { questHash: number; stepHash: number; stepObjectives: Objective[] }
interface Milestone { milestoneHash: number; startDate?: string; endDate?: string; activities?: { activityHash: number }[] }
interface Profile extends GearProfile {
  characterProgressions?: Component<Record<string, {
    quests?: Quest[];
    milestones?: Record<string, Milestone>;
    uninstancedItemObjectives?: Record<string, Objective[]>;
  }>>;
  itemComponents?: GearComponents & { objectives?: Component<Record<string, { objectives: Objective[] }>> };
}

function respond<T>(run: () => Promise<T>) {
  return run().then(
    (value) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] }),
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

export function createDestinyMcp(client: BungieClient, canWrite: boolean, state: PlayerServices) {
  const server = new McpServer({ name: 'emotional-support-screeb', version: '0.1.0' }, {
    instructions: 'Recommend builds from owned gear and live perk/mod/subclass options. Distinguish missing items from unresolved searches. Give keep or skip advice without changing items. On request, preview and equip the build, apply sockets in batches (clear mods and set aspects before dependent choices), then save with the expected items and sockets so Bungie state is verified. Only overwrite a loadout when the player explicitly requests it. Inventory scans report first observed loot, not drop times.',
  });
  const mutate = <T>(run: () => Promise<T>) => respond(() => state.serialize(run));

  server.registerTool('get_account', {
    description: 'List Destiny memberships for the signed-in player and identify the Cross Save primary.',
    annotations: readOnly,
  }, () => respond(async () => {
    const account = await client.account();
    return { bungieName: account.bungieNetUser.displayName,
      primaryMembershipId: account.primaryMembershipId, memberships: account.destinyMemberships };
  }));

  server.registerTool('get_characters', {
    description: 'List the player’s characters, classes, power levels and last played dates.',
    inputSchema: { membershipId }, annotations: readOnly,
  }, ({ membershipId }) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(membershipId), [200]);
    return Object.values(profile.characters?.data ?? {}).map((character) =>
      ({ ...character, className: classes[character.classType] }));
  }));

  server.registerTool('get_progress', {
    description: 'Read the selected character’s tracked quest steps and objectives from Bungie. Use rotation to check time-limited activities.',
    inputSchema: { membershipId, characterId, ...page }, annotations: readOnly,
  }, (args) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, 201, 202, 301]);
    requireCharacter(profile, args.characterId);
    const progress = profile.characterProgressions?.data?.[args.characterId];
    const steps = new Map<number, { objectives: Objective[]; questHash?: number }>();
    for (const quest of progress?.quests ?? []) {
      steps.set(quest.stepHash, { objectives: quest.stepObjectives, questHash: quest.questHash });
    }
    for (const item of profile.characterInventories?.data?.[args.characterId]?.items ?? []) {
      const objectives = (item.itemInstanceId && profile.itemComponents?.objectives?.data?.[item.itemInstanceId]?.objectives) ||
        progress?.uninstancedItemObjectives?.[item.itemHash];
      if (objectives?.length && !steps.has(item.itemHash)) steps.set(item.itemHash, { objectives });
    }
    const candidates = [...steps].slice(args.offset, args.offset + args.limit);
    const objectives = await Promise.all(candidates.map(async ([hash, step]) => {
      const definition = await client.definition(itemDefinition, hash);
      if (!step.questHash && definition && ![12, 15, 26].includes(definition.itemType ?? 0)) return null;
      const quest = step.questHash ? await client.definition(itemDefinition, step.questHash) : undefined;
      return { hash, quest: quest?.displayProperties?.name ?? definition?.setData?.questLineName,
        step: definition?.displayProperties?.name, description: definition?.displayProperties?.description,
        objectives: step.objectives ?? [] };
    }));
    return { objectives: objectives.filter(Boolean), progressionAvailable: Boolean(progress),
      nextOffset: args.offset + args.limit < steps.size ? args.offset + args.limit : null };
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
      return { ...milestone, name: definition?.displayProperties?.name, activities };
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
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, component]);
    if (args.characterId) requireCharacter(profile, args.characterId);
    const charData = args.location === 'equipped' ? profile.characterEquipment?.data : profile.characterInventories?.data;
    if (args.location !== 'vault' && !args.characterId) throw new Error('Choose a character from get_characters.');
    const items = args.location === 'vault' ? profile.profileInventory?.data?.items : charData?.[args.characterId!]?.items;
    if (!items) throw new Error('Bungie did not return the requested inventory.');
    const candidates = items.filter((item) => usableId(item.itemInstanceId) &&
      (args.location === 'vault' || !args.slot || gearSlots[item.bucketHash] === args.slot));
    const rows = await Promise.all(candidates.slice(args.offset, args.offset + args.limit).map((item) =>
      describeItem(client, item, args.location)));
    return { items: args.slot ? rows.filter((row) => row.slot === args.slot) : rows,
      nextOffset: args.offset + args.limit < candidates.length ? args.offset + args.limit : null };
  }));

  server.registerTool('get_build_inventory', {
    description: 'Find build candidates and duplicates across the vault and every character. Includes power, tier, stats by hash, ammo, damage, class compatibility, and locations. Limit and offset page through item definitions before name/slot filtering. Continue if nextOffset is present. Use itemHashes to check ownership or compare copies, and inspect_build_item for actual rolls.',
    inputSchema: { membershipId, characterId, kind: z.enum(['weapon', 'armor', 'subclass']).optional(), slot: slotName.optional(),
      name: z.string().trim().min(1).max(100).optional(), itemHashes: z.array(hash).min(1).max(18).optional(),
      offset: page.offset, limit: z.number().int().min(1).max(22).default(18) }, annotations: readOnly,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, 300, 304]);
    return findBuildGear(client, profile, args);
  }));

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
    description: 'Find gear currently at the Postmaster and inventory instances first seen since Screeb’s last check. The first refresh establishes a baseline. Set refresh=false or use a nonzero offset to reread the observed list without moving the checkpoint. Use inspect_build_item and same-hash inventory copies for keep recommendations.',
    inputSchema: { membershipId, offset: page.offset, limit: page.limit,
      refresh: z.boolean().optional().describe('Defaults to true on the first page. Saves a Screeb-only inventory checkpoint for this player.') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    return recentLoot(client, state, membership, { ...args, refresh: args.refresh ?? args.offset === 0 });
  }));

  server.registerTool('verify_build', {
    description: 'Check whether the requested items and socket plugs actually appear on a character’s equipped gear. Use before saving a crafted build.',
    inputSchema: { membershipId, characterId, expected: expectedBuild }, annotations: readOnly,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<GearProfile>(membership, [200, 205]);
    return checkEquipped(client, membership, profile, args.characterId, args.expected);
  }));

  server.registerTool('get_loadouts', {
    description: 'List in-game loadout slots on a character, including empty slots and preset names.',
    inputSchema: { membershipId, characterId }, annotations: readOnly,
  }, (args) => respond(async () => {
    const profile = await client.profile<Profile>(await client.membership(args.membershipId), [200, 206]);
    requireCharacter(profile, args.characterId);
    const slots = profile.characterLoadouts?.data?.[args.characterId]?.loadouts;
    if (!slots) throw new Error('Bungie did not return loadout slots for this character.');
    return Promise.all(slots.map(async (slot, index) => ({ slot: index + 1, empty: !occupied(slot),
      nameHash: slot.nameHash, name: slot.nameHash ? (await client.definition('DestinyLoadoutNameDefinition', slot.nameHash))?.name : undefined,
      itemIds: slot.items.map((item) => item.itemInstanceId).filter(usableId) })));
  }));

  if (!canWrite) return server;

  server.registerTool('equip_build', {
    description: 'Move selected owned gear through the vault as needed and equip it on the chosen character. Preview first to catch missing items, class or exotic conflicts, and gear equipped on another character. Set preview=false to apply an approved build. Reports partial progress if Bungie declines an action.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(9), preview: z.boolean().default(true) },
    annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    return equipBuild(client, membership, args.characterId, args.itemIds, args.preview);
  }));

  server.registerTool('set_build_sockets', {
    description: 'Set rolled weapon perks, armor mods or subclass options using the owned item ID, socket index and plug hash from inspect_build_item. Set preview=false to apply through Bungie’s free socket action. Run in batches of up to 10. Remove conflicting mods or fragments and install prerequisite aspects before dependent fragments. A failed write stops the batch and returns what was applied.',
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
    if (!item) throw new Error('The requested item is not in the source inventory. Check get_gear.');
    await transfer(client, membership, { itemHash: item.itemHash, itemInstanceId: args.itemId }, args.characterId, args.toVault);
    return { itemId: args.itemId, transferredTo: args.toVault ? 'vault' : args.characterId };
  }));

  server.registerTool('equip_gear', {
    description: 'Equip items already on the selected character. Transfer items held elsewhere first. Check individual results before saving a loadout.',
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
    description: 'Save currently equipped gear and subclass to an in-game slot. For crafted builds pass expected gear and sockets to prevent saving a partial build. Set overwrite only when the player explicitly approves replacing that slot.',
    inputSchema: { membershipId, characterId, slot: slotNumber, overwrite: z.boolean().default(false), expected: expectedBuild.optional() }, annotations: write,
  }, (args) => mutate(async () => {
    const membership = await client.membership(args.membershipId);
    const components = args.expected ? [200, 205, 206] : [200, 206];
    let profile = await client.profile<Profile>(membership, components);
    let verification = args.expected && await checkEquipped(client, membership, profile, args.characterId, args.expected);
    if (args.expected && verification?.matches === false) {
      // The game profile can lag after a successful equip or socket write.
      for (const wait of [850, 1450]) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        profile = await client.profile<Profile>(membership, components);
        verification = await checkEquipped(client, membership, profile, args.characterId, args.expected);
        if (verification.matches) break;
      }
    }
    if (verification?.matches === false) return { saved: false, verification };
    const loadout = requireLoadout(profile, args.characterId, args.slot);
    if (occupied(loadout) && !args.overwrite) throw new Error('That slot is occupied. Choose an empty slot or explicitly approve overwriting it.');
    const presets = loadout.nameHash && loadout.colorHash && loadout.iconHash ? undefined : await client.loadoutPresets();
    await client.request('/Destiny2/Actions/Loadouts/SnapshotLoadout/', {
      characterId: args.characterId, membershipType: membership.membershipType, loadoutIndex: args.slot - 1,
      nameHash: loadout.nameHash || presets?.loadoutNameHashes[0],
      colorHash: loadout.colorHash || presets?.loadoutColorHashes[0],
      iconHash: loadout.iconHash || presets?.loadoutIconHashes[0],
    });
    return { savedSlot: args.slot, characterId: args.characterId, replacedExisting: occupied(loadout), verification };
  }));
  return server;
}
