import { BungieClient, type Definition, type Membership } from './bungie.ts';
import {
  gearSlots, gearSummary, inventoryComponents, itemDefinition, listOwned, postmasterBucket, requireCharacter,
  type GearProfile, type ItemDetails, type OwnedItem,
} from './inventory.ts';
import { socketChoices, type SocketChange } from './sockets.ts';

export interface BuildSelection { itemIds?: string[]; sockets?: SocketChange[] }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => error instanceof Error ? error.message : 'Bungie did not confirm the action.';

export async function describeOwned(client: BungieClient, profile: GearProfile, item: OwnedItem, definition?: Definition) {
  const def = definition ?? await client.definition(itemDefinition, item.itemHash);
  return { ...gearSummary(item, def, profile.itemComponents?.instances?.data?.[item.itemInstanceId],
    profile.itemComponents?.stats?.data?.[item.itemInstanceId]), location: item.location, characterId: item.characterId };
}

export async function findBuildGear(client: BungieClient, profile: GearProfile, args: {
  characterId: string; kind?: 'weapon' | 'armor' | 'subclass'; slot?: string; name?: string;
  itemHashes?: number[]; offset: number; limit: number;
}) {
  const target = requireCharacter(profile, args.characterId);
  const hashes = new Set(args.itemHashes);
  const accountItems = [...listOwned(profile).values()];
  const ownedHashes = new Set(accountItems.map(({ itemHash }) => itemHash));
  const groups = new Map<number, OwnedItem[]>();
  const name = args.name?.trim().toLowerCase();
  for (const item of accountItems) {
    if (item.location === 'postmaster' || (hashes.size && !hashes.has(item.itemHash))) continue;
    // The vault uses a single bucket. Item definitions, combined with live instance data, identify the real slot.
    const instance = profile.itemComponents?.instances?.data?.[item.itemInstanceId];
    const slot = gearSlots[item.bucketHash];
    if (args.kind === 'weapon' && instance?.energy) continue;
    if (args.kind === 'armor' && instance?.damageType) continue;
    if (args.slot && slot && args.slot !== slot) continue;
    const group = groups.get(item.itemHash) ?? [];
    group.push(item);
    groups.set(item.itemHash, group);
  }
  const entries = [...groups].slice(args.offset, args.offset + args.limit);
  const results = await Promise.all(entries.map(async ([hash, copies]) => {
    const def = await client.definition(itemDefinition, hash);
    if (!def) return { hash, definitionMissing: true as const };
    const kind = { weapon: 3, armor: 2, subclass: 16 };
    if (args.kind && def.itemType !== kind[args.kind]) return null;
    if (!args.kind && def.itemType !== 3 && def.itemType !== 2 && def.itemType !== 16) return null;
    if (args.slot && gearSlots[def.inventory?.bucketTypeHash ?? copies[0].bucketHash] !== args.slot) return null;
    if (def.classType !== undefined && def.classType < 3 && def.classType !== target.classType) return null;
    if (name && !def.displayProperties?.name?.toLowerCase().includes(name)) return null;
    return { hash, name: def.displayProperties?.name, copies: await Promise.all(copies.map(async (item) => ({
      ...await describeOwned(client, profile, item, def),
      availableToEquip: item.location !== 'equipped' || item.characterId === target.characterId,
    }))) };
  }));
  return {
    items: results.filter((row) => row && !('definitionMissing' in row)),
    unresolvedHashes: results.flatMap((row) => row && 'definitionMissing' in row ? [row.hash] : []),
    unownedHashes: args.offset === 0 && hashes.size ? [...hashes].filter((hash) => !ownedHashes.has(hash)) : [],
    postmasterHashes: args.offset === 0 && hashes.size ? [...new Set(accountItems
      .filter((item) => item.location === 'postmaster' && hashes.has(item.itemHash)).map(({ itemHash }) => itemHash))] : [],
    nextOffset: args.offset + args.limit < groups.size ? args.offset + args.limit : null,
  };
}

export async function equipBuild(client: BungieClient, membership: Membership, characterId: string,
  itemIds: string[], preview: boolean) {
  const profile = await client.profile<GearProfile>(membership, inventoryComponents);
  const character = requireCharacter(profile, characterId);
  const owned = listOwned(profile);
  const problems: Array<{ itemId: string; reason: string }> = [];
  const chosen = await Promise.all([...new Set(itemIds)].map(async (id) => {
    const item = owned.get(id);
    if (!item) { problems.push({ itemId: id, reason: 'Not in this membership’s inventory.' }); return; }
    const definition = await client.definition(itemDefinition, item.itemHash);
    const slot = gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash];
    if (!definition || !slot) { problems.push({ itemId: id, reason: 'Bungie did not identify an equippable build slot.' }); return; }
    if (definition.classType !== undefined && definition.classType < 3 && definition.classType !== character.classType) {
      problems.push({ itemId: id, reason: 'Not compatible with the selected class.' });
    }
    if (item.location === 'postmaster') problems.push({ itemId: id, reason: 'Retrieve it from the Postmaster first.' });
    const moving = item.characterId !== characterId;
    if (moving && (item.location === 'equipped' || ((item.transferStatus ?? 0) & 2))) {
      problems.push({ itemId: id, reason: 'This item cannot move from its current location. Unequip it on its current character if needed.' });
    }
    return { item, definition, slot, moving };
  }));
  const selection = chosen.filter((row) => row !== undefined);
  const buildSlots = new Set<string>();
  for (const row of selection) {
    if (buildSlots.has(row.slot)) problems.push({ itemId: row.item.itemInstanceId, reason: `Multiple items target the ${row.slot} slot.` });
    buildSlots.add(row.slot);
  }

  const retained = await Promise.all((profile.characterEquipment?.data?.[characterId]?.items ?? []).filter((item) => {
    const slot = gearSlots[item.bucketHash];
    return slot && !buildSlots.has(slot);
  }).map(async (item) => ({ item, definition: await client.definition(itemDefinition, item.itemHash) })));
  const unique = new Map<string, string | undefined>();
  for (const { item, definition } of [...selection, ...retained]) {
    const label = equipLimit(definition);
    if (!label) continue;
    if (unique.has(label)) problems.push({ itemId: item.itemInstanceId ?? '',
      reason: `This selection conflicts with ${unique.get(label) ?? 'another item'} in the final equipped set.` });
    unique.set(label, definition?.displayProperties?.name);
  }
  const plan = selection.map(({ item, definition, slot, moving }) => ({ itemId: item.itemInstanceId,
    name: definition.displayProperties?.name, slot, from: item.location, fromCharacter: item.characterId, needsTransfer: moving }));
  if (preview || problems.length) return { preview, ready: problems.length === 0, plan, problems };

  const transfers: Array<{ itemId: string; to: string }> = [];
  try {
    for (const { item, moving } of selection) {
      if (!moving) continue;
      if (item.location === 'inventory' && item.characterId) {
        await transfer(client, membership, item, item.characterId, true);
        transfers.push({ itemId: item.itemInstanceId, to: 'vault' });
        await delay(250);
      }
      await transfer(client, membership, item, characterId, false);
      transfers.push({ itemId: item.itemInstanceId, to: characterId });
      await delay(250);
    }
    const changes = selection.filter(({ item }) => item.location !== 'equipped').map(({ item }) => item.itemInstanceId);
    const result = changes.length ? await client.request<{ equipResults: Array<{ itemInstanceId: string; equipStatus: number }> }>(
      '/Destiny2/Actions/Items/EquipItems/', { characterId, membershipType: membership.membershipType, itemIds: changes }) : undefined;
    const results = changes.map((itemId) => ({ itemId,
      status: result?.equipResults?.find((entry) => entry.itemInstanceId === itemId)?.equipStatus ?? null }));
    return { complete: results.every(({ status }) => status === 1), plan, transfers, results };
  } catch (error) {
    return { complete: false, plan, transfers, error: message(error), recheckInventory: true };
  }
}

function equipLimit(definition?: Definition) {
  const block = definition?.equippingBlock;
  return block?.uniqueLabelHash ? String(block.uniqueLabelHash) : block?.uniqueLabel || undefined;
}

export function transfer(client: BungieClient, membership: Membership, item: Pick<OwnedItem, 'itemHash' | 'itemInstanceId'>, characterId: string, toVault: boolean) {
  return client.request('/Destiny2/Actions/Items/TransferItem/', {
    itemReferenceHash: item.itemHash, itemId: item.itemInstanceId, stackSize: 1, transferToVault: toVault,
    characterId, membershipType: membership.membershipType,
  });
}

export async function setBuildSockets(client: BungieClient, membership: Membership, characterId: string,
  changes: SocketChange[], preview: boolean) {
  const profile = await client.profile<GearProfile>(membership, [200, 201, 205, 305]);
  const target = requireCharacter(profile, characterId);
  // GetItem can retain the previous owner after a transfer. Use the character inventory for location.
  const carriedItems = new Set([
    ...(profile.characterEquipment?.data?.[characterId]?.items ?? []),
    ...(profile.characterInventories?.data?.[characterId]?.items ?? []),
  ].filter((item) => item.bucketHash !== postmasterBucket).map((item) => item.itemInstanceId));
  const itemIds = [...new Set(changes.map(({ itemId }) => itemId))];
  const loaded = new Map(await Promise.all(itemIds.map(async (id) => {
    const item = await client.item<ItemDetails>(membership, id, [305, 307, 310]);
    const hash = item.item?.data?.itemHash;
    const definition = hash ? await client.definition(itemDefinition, hash) : undefined;
    return [id, { item, definition }] as const;
  })));
  const seen = new Set<string>();
  const plan = [];
  const problems = [];
  for (const change of changes) {
    const row = loaded.get(change.itemId)!;
    const name = row.definition?.displayProperties?.name;
    const socket = row.item.sockets?.data?.sockets[change.socketIndex];
    const key = `${change.itemId}:${change.socketIndex}`;
    if (seen.has(key)) { problems.push({ ...change, reason: 'A socket can only have one requested plug per batch.' }); continue; }
    seen.add(key);
    if (!carriedItems.has(change.itemId) || !row.definition || ![2, 3, 16].includes(row.definition.itemType ?? 0)) {
      problems.push({ ...change, name, reason: 'Choose weapon, armor, or subclass gear on the selected character.' });
      continue;
    }
    if (row.definition.classType !== undefined && row.definition.classType < 3 && row.definition.classType !== target.classType) {
      problems.push({ ...change, name, reason: 'This item is for a different class.' });
      continue;
    }
    if (!socket || socket.isVisible === false) {
      problems.push({ ...change, name, reason: 'This socket is unavailable. Equip any prerequisite aspects first and inspect it again.' });
      continue;
    }
    const options = await socketChoices(client, row.definition, row.item, profile, characterId, change.socketIndex);
    const choice = options.find(({ plugHash }) => plugHash === change.plugHash);
    if (!choice) {
      problems.push({ ...change, name, reason: 'Bungie did not list this option on the owned item or its socket. Check the roll, unlock, and socket index.' });
      continue;
    }
    plan.push({ ...change, name, previousPlug: socket.plugHash ?? null, canInsert: choice.canInsert,
      failureIndexes: choice.failureIndexes, alreadyInstalled: socket.plugHash === change.plugHash });
  }
  if (preview || problems.length) return { preview, ready: problems.length === 0, plan, problems };
  const installed = [];
  for (const change of plan) {
    if (change.alreadyInstalled) continue;
    try {
      await client.request('/Destiny2/Actions/Items/InsertSocketPlugFree/', {
        characterId, membershipType: membership.membershipType, itemId: change.itemId,
        plug: { socketArrayType: 0, socketIndex: change.socketIndex, plugItemHash: change.plugHash },
      });
      installed.push(change);
      await delay(550);
    } catch (error) {
      return { complete: false, installed, failed: { ...change, error: message(error) }, recheckSockets: true };
    }
  }
  return { complete: true, installed, alreadyInstalled: plan.filter((change) => change.alreadyInstalled) };
}

export async function checkEquipped(client: BungieClient, membership: Membership, profile: GearProfile,
  characterId: string, expected: BuildSelection) {
  requireCharacter(profile, characterId);
  const items = profile.characterEquipment?.data?.[characterId]?.items;
  if (!items) throw new Error('Bungie did not report the equipped gear.');
  const equipped = new Set(items.map(({ itemInstanceId }) => itemInstanceId));
  const missingItems = (expected.itemIds ?? []).filter((id) => !equipped.has(id));
  const socketChanges = expected.sockets ?? [];
  const socketItemIds = new Set(socketChanges.map(({ itemId }) => itemId).filter((id) => equipped.has(id)));
  // After socket writes, GetProfile can return an old socket snapshot even when GetItem is current.
  const currentSockets = new Map(await Promise.all([...socketItemIds].map(async (id) => {
    const item = await client.item<ItemDetails>(membership, id, [305]);
    return [id, item.sockets?.data?.sockets] as const;
  })));
  const wrongSockets = [];
  const inactiveSockets = [];
  for (const change of socketChanges) {
    const socket = currentSockets.get(change.itemId)?.[change.socketIndex];
    if (!equipped.has(change.itemId) || socket?.plugHash !== change.plugHash) {
      wrongSockets.push({ ...change, observed: socket?.plugHash ?? null });
    } else if (socket.isEnabled === false) inactiveSockets.push(change);
  }
  return { matches: !missingItems.length && !wrongSockets.length, missingItems, wrongSockets, inactiveSockets };
}
