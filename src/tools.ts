import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BungieClient } from './bungie.ts';

const id = z.string().regex(/^\d{1,20}$/).describe('A Destiny ID as a decimal string');
const membershipId = id.optional().describe('Use the Cross Save primary by default. See get_account.');
const characterId = id.describe('Character ID from get_characters');
const slotNumber = z.number().int().min(1).max(30).describe('One-based in-game loadout slot');
const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(15).default(10) };
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

interface Item { itemHash: number; itemInstanceId?: string; bucketHash: number }
interface Character { characterId: string; classType: number; light: number; dateLastPlayed: string }
interface Loadout { nameHash: number; colorHash: number; iconHash: number; items: { itemInstanceId: string }[] }
interface Objective { objectiveHash: number; progress?: number; completionValue: number; complete: boolean }
interface Quest { questHash: number; stepHash: number; stepObjectives: Objective[] }
interface Milestone { milestoneHash: number; startDate?: string; endDate?: string; activities?: { activityHash: number }[] }
interface Component<T> { data?: T }
interface Profile {
  characters?: Component<Record<string, Character>>;
  profileInventory?: Component<{ items: Item[] }>;
  characterInventories?: Component<Record<string, { items: Item[] }>>;
  characterEquipment?: Component<Record<string, { items: Item[] }>>;
  characterLoadouts?: Component<Record<string, { loadouts: Loadout[] }>>;
  characterProgressions?: Component<Record<string, {
    quests?: Quest[];
    milestones?: Record<string, Milestone>;
    uninstancedItemObjectives?: Record<string, Objective[]>;
  }>>;
  itemComponents?: { objectives?: Component<Record<string, { objectives: Objective[] }>> };
}

const gearSlots = {
  1498876634: 'kinetic', 2465295065: 'energy', 953998645: 'power',
  3448274439: 'helmet', 3551918588: 'gauntlets', 14239492: 'chest',
  20886954: 'legs', 1585787867: 'class item', 3284755031: 'subclass',
} as Record<number, string>;
const classes = ['Titan', 'Hunter', 'Warlock'];
const usableId = (value?: string) => !!value && value !== '0';
const itemType = 'DestinyInventoryItemDefinition';

function respond<T>(run: () => Promise<T>) {
  return run().then(
    (value) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] }),
    (error: unknown) => ({ content: [{ type: 'text' as const,
      text: error instanceof Error ? error.message : 'The Destiny request failed.' }], isError: true }),
  );
}

function requireCharacter(profile: Profile, id: string) {
  const character = profile.characters?.data?.[id];
  if (!character) throw new Error('That character is not on the selected Destiny membership.');
  return character;
}

function requireLoadout(profile: Profile, id: string, slot: number) {
  requireCharacter(profile, id);
  const loadout = profile.characterLoadouts?.data?.[id]?.loadouts[slot - 1];
  if (!loadout || !Array.isArray(loadout.items)) throw new Error('That loadout slot is unavailable.');
  return loadout;
}

function occupied(loadout: Loadout) {
  return loadout.items.some((item) => usableId(item.itemInstanceId));
}

async function describeItem(client: BungieClient, item: Item, location: string) {
  const definition = await client.definition(itemType, item.itemHash);
  return { name: definition?.displayProperties?.name, type: definition?.itemTypeDisplayName,
    itemHash: item.itemHash, itemId: item.itemInstanceId,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash], location };
}

export function createDestinyMcp(client: BungieClient, canWrite: boolean) {
  const server = new McpServer({ name: 'emotional-support-screeb', version: '0.1.0' }, {
    instructions: 'Use account, progress, rotation and inventory data to recommend next steps. For a build, show the character, gear and target slot first. When asked to save, check the equipped gear and loadout slots. Only overwrite an occupied slot when the player explicitly requests that slot be replaced.',
  });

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
      const definition = await client.definition(itemType, hash);
      if (!step.questHash && definition && ![12, 15, 26].includes(definition.itemType ?? 0)) return null;
      const quest = step.questHash ? await client.definition(itemType, step.questHash) : undefined;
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
      slot: z.enum(['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item', 'subclass']).optional(),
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

  server.registerTool('transfer_gear', {
    description: 'Move one unequipped item from the vault to the chosen character or from that character to the vault.',
    inputSchema: { membershipId, characterId, itemId: id, toVault: z.boolean() }, annotations: write,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, args.toVault ? 201 : 102]);
    requireCharacter(profile, args.characterId);
    const items = args.toVault ? profile.characterInventories?.data?.[args.characterId]?.items : profile.profileInventory?.data?.items;
    const item = items?.find((item) => item.itemInstanceId === args.itemId);
    if (!item) throw new Error('The requested item is not in the source inventory. Check get_gear.');
    await client.request('/Destiny2/Actions/Items/TransferItem/', {
      itemReferenceHash: item.itemHash, itemId: args.itemId, stackSize: 1, transferToVault: args.toVault,
      characterId: args.characterId, membershipType: membership.membershipType,
    });
    return { itemId: args.itemId, transferredTo: args.toVault ? 'vault' : args.characterId };
  }));

  server.registerTool('equip_gear', {
    description: 'Equip items already on the selected character. Transfer items held elsewhere first. Check individual results before saving a loadout.',
    inputSchema: { membershipId, characterId, itemIds: z.array(id).min(1).max(12) }, annotations: write,
  }, (args) => respond(async () => {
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
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, 206]);
    if (!occupied(requireLoadout(profile, args.characterId, args.slot))) throw new Error('That loadout slot is empty.');
    await client.request('/Destiny2/Actions/Loadouts/EquipLoadout/', {
      characterId: args.characterId, membershipType: membership.membershipType, loadoutIndex: args.slot - 1,
    });
    return { equippedSlot: args.slot, characterId: args.characterId };
  }));

  server.registerTool('save_loadout', {
    description: 'Save currently equipped gear and subclass to an in-game slot. Set overwrite only when the player explicitly approves replacing that slot.',
    inputSchema: { membershipId, characterId, slot: slotNumber, overwrite: z.boolean().default(false) }, annotations: write,
  }, (args) => respond(async () => {
    const membership = await client.membership(args.membershipId);
    const profile = await client.profile<Profile>(membership, [200, 206]);
    const loadout = requireLoadout(profile, args.characterId, args.slot);
    if (occupied(loadout) && !args.overwrite) throw new Error('That slot is occupied. Choose an empty slot or explicitly approve overwriting it.');
    const presets = loadout.nameHash && loadout.colorHash && loadout.iconHash ? undefined : await client.loadoutPresets();
    await client.request('/Destiny2/Actions/Loadouts/SnapshotLoadout/', {
      characterId: args.characterId, membershipType: membership.membershipType, loadoutIndex: args.slot - 1,
      nameHash: loadout.nameHash || presets?.loadoutNameHashes[0],
      colorHash: loadout.colorHash || presets?.loadoutColorHashes[0],
      iconHash: loadout.iconHash || presets?.loadoutIconHashes[0],
    });
    return { savedSlot: args.slot, characterId: args.characterId, replacedExisting: occupied(loadout) };
  }));
  return server;
}
