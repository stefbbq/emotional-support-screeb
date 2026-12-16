import { BungieClient, BungieThrottle, type Definition, type Membership } from './bungie.ts';
import {
  gearSlots, gearSummary, inventoryComponents, itemDefinition, listOwned, occupied, postmasterBucket, requireCharacter, requireLoadout,
  type GearProfile, type ItemDetails, type OwnedItem,
} from './inventory.ts';
import { socketChoices, type SocketChange } from './sockets.ts';
import { inventory } from './search.ts';
import { dispatch, type Journal, type Selection } from './operations.ts';
import { describeStyle, saveStyle, verifyLoadout } from './loadouts.ts';
import { armorMod } from './armor.ts';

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
  itemHashes?: number[]; minPower?: number; offset: number; limit: number;
}) {
  const { rows, owned, coverage } = await inventory(client, profile, args);
  const groups = new Map<number, typeof rows>();
  for (const row of rows) {
    if (row.location === 'postmaster') continue;
    if (!groups.has(row.itemHash)) groups.set(row.itemHash, []);
    groups.get(row.itemHash)!.push(row);
  }
  const hashes = new Set(args.itemHashes);
  const all = [...owned.values()];
  const entries = [...groups].slice(args.offset, args.offset + args.limit);
  return { ...coverage, totalDefinitions: groups.size,
    items: entries.map(([hash, rows]) => ({ hash, name: rows[0].name, copies: rows.map(row => ({
      ...row, stats: gearSummary(owned.get(row.itemId!)!, undefined, undefined,
        profile.itemComponents?.stats?.data?.[row.itemId!]).stats,
      availableToEquip: !['blocked', 'replace_on_source'].includes(row.action),
    })) })),
    unownedHashes: coverage.missingLocations.length ? [] : [...hashes].filter(hash => !all.some(i => i.itemHash === hash)),
    postmasterHashes: [...hashes].filter(hash => all.some(i => i.itemHash === hash && i.location === 'postmaster')),
    nextOffset: args.offset + args.limit < groups.size ? args.offset + args.limit : null };
}

export async function equipBuild(client: BungieClient, membership: Membership, characterId: string,
  itemIds: string[], preview: boolean, snapshot?: GearProfile, journal?: Journal) {
  const profile = snapshot ?? await client.profile<GearProfile>(membership, inventoryComponents);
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
        await transfer(client, membership, item, item.characterId, true, journal);
        transfers.push({ itemId: item.itemInstanceId, to: 'vault' });
        await delay(250);
      }
      await transfer(client, membership, item, characterId, false, journal);
      transfers.push({ itemId: item.itemInstanceId, to: characterId });
      await delay(250);
    }
    const changes = selection.filter(({ item }) => item.location !== 'equipped').map(({ item }) => item.itemInstanceId);
    const result = changes.length ? await dispatch<{ equipResults: Array<{ itemInstanceId: string; equipStatus: number }> }>(
      client, journal, 'equip:' + characterId, '/Destiny2/Actions/Items/EquipItems/', { characterId, membershipType: membership.membershipType, itemIds: changes }) : undefined;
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

export function transfer(client: BungieClient, membership: Membership, item: Pick<OwnedItem, 'itemHash' | 'itemInstanceId'>, characterId: string, toVault: boolean, journal?: Journal) {
  return dispatch(client, journal, (toVault ? 'vault:' : 'transfer:') + item.itemInstanceId, '/Destiny2/Actions/Items/TransferItem/', {
    itemReferenceHash: item.itemHash, itemId: item.itemInstanceId, stackSize: 1, transferToVault: toVault,
    characterId, membershipType: membership.membershipType,
  });
}

async function planBuildSockets(client: BungieClient, membership: Membership, characterId: string,
  changes: SocketChange[], profile: GearProfile, plannedItems: string[] = [], journal?: Journal) {
  const target = requireCharacter(profile, characterId);
  // GetItem can retain the previous owner after a transfer. Use the character inventory for location.
  const carriedItems = new Set([
    ...(profile.characterEquipment?.data?.[characterId]?.items ?? []),
    ...(profile.characterInventories?.data?.[characterId]?.items ?? []),
  ].filter((item) => item.bucketHash !== postmasterBucket).map((item) => item.itemInstanceId));
  for (const id of plannedItems) carriedItems.add(id);
  const itemIds = [...new Set(changes.map(({ itemId }) => itemId))].filter((id) => carriedItems.has(id));
  const loaded = new Map(await Promise.all(itemIds.map(async (id) => {
    const item = await client.item<ItemDetails>(membership, id, [300, 305, 307, 310]);
    const hash = item.item?.data?.itemHash;
    const definition = hash ? await client.definition(itemDefinition, hash) : undefined;
    return [id, { item, definition }] as const;
  })));
  const seen = new Set<string>();
  const plan = [];
  const problems = [];
  // GetItem may lag a successful insert. Keep same-item dependencies (including
  // energy costs) together, but let other equipped pieces make progress.
  const pending = [];
  const deferred = new Set<string>();
  if (journal) for (const change of changes) {
    const key = socketKey(change);
    const sent = journal.data.writes[key];
    if (!sent) continue;
    const socket = loaded.get(change.itemId)?.item.sockets?.data?.sockets[change.socketIndex];
    if (!socket || socket.plugHash === change.plugHash) continue;
    if (journal.data.previousPlugs?.[key] !== (socket.plugHash ?? null)) {
      problems.push({ ...change, reason: 'The socket now holds a different plug than the preview or requested change. Preview again.' });
      continue;
    }
    pending.push({ ...change, sent });
    deferred.add(change.itemId);
  }
  for (const change of changes) {
    if (deferred.has(change.itemId)) continue;
    const row = loaded.get(change.itemId);
    const name = row?.definition?.displayProperties?.name;
    const socket = row?.item.sockets?.data?.sockets[change.socketIndex];
    const key = `${change.itemId}:${change.socketIndex}`;
    if (seen.has(key)) { problems.push({ ...change, reason: 'A socket can only have one requested plug per batch.' }); continue; }
    seen.add(key);
    if (!row?.definition || ![2, 3, 16].includes(row.definition.itemType ?? 0)) {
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
    const before = armorMod(socket.plugHash), after = armorMod(change.plugHash);
    const mod = row.definition.itemType === 2 && after && before ?
      { from: before.name, to: after.name, cost: after.cost, delta: after.cost - before.cost } : undefined;
    if (mod && socket.plugHash !== change.plugHash && (choice.source === 'definition' || choice.canInsert !== true ||
        choice.failureIndexes?.length || socket.isEnabled === false)) {
      problems.push({ ...change, name, reason: 'The armor mod is not currently insertable on this item.' });
      continue;
    }
    plan.push({ ...change, name, mod, previousPlug: socket.plugHash ?? null, canInsert: choice.canInsert,
      failureIndexes: choice.failureIndexes, alreadyInstalled: socket.plugHash === change.plugHash });
  }
  for (const [itemId, row] of loaded) {
    const mods = plan.filter(p => p.itemId === itemId && p.mod && !p.alreadyInstalled);
    if (!mods.length) continue;
    const energy = row.item.instance?.data?.energy ?? profile.itemComponents?.instances?.data?.[itemId]?.energy;
    const delta = mods.reduce((sum, p) => sum + p.mod!.delta, 0);
    if (!energy || !Number.isFinite(energy.energyUsed) || !energy.energyCapacity ||
        energy.energyUsed + delta > energy.energyCapacity || energy.energyUsed + delta < 0) {
      problems.push({ itemId, reason: 'Cannot fit these armor mods within the reported energy budget.', energy, delta });
    }
  }
  // Free energy before spending it. Preserve the order of prerequisite subclass plugs.
  plan.sort((a, b) => (a.mod?.delta ?? 0) - (b.mod?.delta ?? 0));
  return { ready: problems.length === 0, plan, problems, pending };
}

export async function setBuildSockets(client: BungieClient, membership: Membership, characterId: string,
  changes: SocketChange[], preview: boolean) {
  const profile = await client.profile<GearProfile>(membership, [200, 201, 205, 305]);
  const prepared = await planBuildSockets(client, membership, characterId, changes, profile);
  if (preview || !prepared.ready) return { preview, ...prepared };
  return writeBuildSockets(client, membership, characterId, prepared.plan);
}

async function writeBuildSockets(client: BungieClient, membership: Membership, characterId: string,
  plan: Awaited<ReturnType<typeof planBuildSockets>>['plan'], maxWrites = Infinity, deadline = Infinity, journal?: Journal) {
  // Avoid stranding the last mod of every item at a work-slice boundary.
  // The input already releases energy before spending it on each item.
  const pending = plan.filter((change) => !change.alreadyInstalled);
  if (journal) {
    const order = new Map([...new Set(pending.map(c => c.itemId))].map((id, i) => [id, i]));
    pending.sort((a, b) => order.get(a.itemId)! - order.get(b.itemId)!);
  }
  const installed = [];
  let nextWriteAt = 0;
  const insert = (change: SocketChange) => dispatch(client, journal, socketKey(change), '/Destiny2/Actions/Items/InsertSocketPlugFree/', {
    characterId, membershipType: membership.membershipType, itemId: change.itemId,
    plug: { socketArrayType: 0, socketIndex: change.socketIndex, plugItemHash: change.plugHash },
  });
  for (const change of pending.slice(0, maxWrites)) {
    if (Date.now() >= deadline || nextWriteAt >= deadline) break;
    try {
      const wait = nextWriteAt - Date.now();
      if (wait > 0) await delay(wait);
      nextWriteAt = Date.now() + 550;
      try {
        await insert(change);
      } catch (error) {
        // This rejection means Bungie did not run the write. A timeout can have an unknown outcome.
        if (!(error instanceof BungieThrottle) || error.retryAfterMs > 2000 || Date.now() + error.retryAfterMs >= deadline) throw error;
        await delay(error.retryAfterMs);
        nextWriteAt = Date.now() + 550;
        await insert(change);
      }
      installed.push(change);
    } catch (error) {
      return { complete: false, installed, failed: { ...change, error: message(error) }, recheckSockets: true };
    }
  }
  const remaining = pending.length - installed.length;
  return { complete: remaining === 0, installed, remaining,
    alreadyInstalled: plan.filter((change) => change.alreadyInstalled) };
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

function socketKey(change: SocketChange) {
  return 'socket:' + change.itemId + ':' + change.socketIndex;
}

export async function saveBuild(client: BungieClient, membership: Membership, characterId: string, slot: number,
  overwrite: boolean, expected: BuildSelection | undefined, journal: Journal) {
  if (journal.data.writes.save) return { ...await verifyLoadout(client, membership, journal), verification: undefined };
  const read = () => client.profile<GearProfile>(membership, [200, 205, 206]);
  const guard = (profile: GearProfile) => {
    const row = requireLoadout(profile, characterId, slot);
    if (occupied(row) && !overwrite) throw new Error('That slot is occupied. Choose an empty slot or explicitly approve overwriting it.');
    if (journal.data.sources?.slot && journal.data.sources.slot !== JSON.stringify(row))
      throw new Error('Slot changed since preview. No snapshot was sent.');
    return row;
  };
  let profile = await read();
  const row = guard(profile);
  const presets = await saveStyle(client, profile, characterId, slot, journal);
  const gearIds = (p: GearProfile) => (p.characterEquipment?.data?.[characterId]?.items ?? [])
    .flatMap(i => gearSlots[i.bucketHash] && i.itemInstanceId ? [i.itemInstanceId] : []).sort();
  const selection = expected ?? { itemIds: gearIds(profile) };
  let verification;
  for (const wait of [0, 400, 1000]) {
    if (wait) { await delay(wait); profile = await read(); }
    verification = await checkEquipped(client, membership, profile, characterId, selection);
    if (verification.matches && !verification.inactiveSockets.length) break;
  }
  if (!verification?.matches || verification.inactiveSockets.length) return { saved: false, outcome: 'failed', verification,
    reason: 'Requested gear or sockets are not active. No snapshot was sent.' };
  const savedItems = gearIds(profile);
  profile = await read();
  const fresh = guard(profile);
  if (!savedItems.length || JSON.stringify(savedItems) !== JSON.stringify(gearIds(profile))
    || JSON.stringify(fresh) !== JSON.stringify(row)) {
    return { saved: false, outcome: 'failed', verification, reason: 'Equipment or destination changed. Preview again.' };
  }
  journal.data.savedItems = savedItems;
  journal.data.beforeMint = profile.responseMintedTimestamp;
  journal.data.submittedAt = Date.now();
  try {
    await dispatch(client, journal, 'save', '/Destiny2/Actions/Loadouts/SnapshotLoadout/', {
      characterId, membershipType: membership.membershipType, loadoutIndex: slot - 1, ...presets,
    });
  } catch (error) {
    if (!journal.data.writes.save) return { saved: false, verification, outcome: 'failed', stage: 'save', reason: message(error),
      next: 'Bungie declined the snapshot. Review the request before retrying the save only.' };
  }
  return { ...await verifyLoadout(client, membership, journal, true), verification,
    replacedExisting: occupied(row), verifiedAgainst: expected ? 'requested selection' : 'current equipment only' };
}

export async function applyBuild(client: BungieClient, membership: Membership, args: Selection & { preview: boolean },
  journal: Journal, byId: boolean) {
  const deadline = Date.now() + 12_000;
  const { characterId, itemIds, sockets, slot, overwrite, preview, replacements = [] } = args;
  const writes = journal.data.writes;
  const expected = { itemIds, sockets };
  const blocked = (stage: string, reason: string) => ({ status: 'blocked', stage, reason, writes });
  const waiting = (stage: string, pendingSockets = 0) => ({
    status: 'continue', stage, slot, waitingForReadback: true, retryAfterMs: 2000, pendingSockets,
    remainingSockets: sockets.filter(s => !writes[socketKey(s)] &&
      journal.data.previousPlugs?.[socketKey(s)] !== s.plugHash).length,
    reason: 'Waiting for Bungie to reflect prior changes. No snapshot has been sent.',
    next: 'Continue this same plan after the indicated delay. Do not repeat writes or start a new plan.',
  });
  const waitingOnSockets = (verification?: Awaited<ReturnType<typeof checkEquipped>>) =>
    verification && !verification.missingItems.length && !verification.inactiveSockets.length &&
    verification.wrongSockets.length && verification.wrongSockets.every(s =>
      writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] === s.observed);
  const save = async () => {
    const result = await saveBuild(client, membership, characterId, slot!, overwrite, expected, journal);
    if (!writes.save && result.outcome === 'failed' && waitingOnSockets(result.verification))
      return waiting('verify', result.verification!.wrongSockets.length);
    return { status: result.outcome === 'confirmed' ? 'saved' : result.outcome === 'failed' ? 'blocked' : result.outcome,
      stage: 'save', ...result };
  };
  if (!preview && writes.save) return save();
  if (sockets.some(({ itemId }) => !itemIds.includes(itemId))) {
    return blocked('preview', 'Every socket change must target an item included in the build.');
  }
  const read = () => client.profile<GearProfile>(membership, [...inventoryComponents, 206, 305]);
  let profile = await read();
  const target = slot === undefined ? undefined : requireLoadout(profile, characterId, slot);
  if (target && occupied(target) && !overwrite) return blocked('save', 'The requested loadout slot is occupied.');
  const presets = slot && target ? await saveStyle(client, profile, characterId, slot, journal, itemIds) : undefined;
  const sourceChanges: { characterId: string; equippedId: string; replacementId: string; name?: string }[] = [];
  const owned = listOwned(profile);
  const sources = Object.fromEntries(itemIds.map(id => [id, (owned.get(id)?.characterId ?? '') + '/' + owned.get(id)?.location]));
  if (target) sources.slot = JSON.stringify(target);
  const equippedBefore = profile.characterEquipment?.data?.[characterId]?.items ?? [];
  sources.equipped = JSON.stringify(equippedBefore.filter(i => gearSlots[i.bucketHash]).map(i => i.itemInstanceId).sort());
  if (journal.data.sources && !preview) {
    const original = journal.data.sources;
    if (original.slot !== sources.slot) return blocked('save', 'Destination changed since preview.');
    if (!writes['equip:' + characterId] && original.equipped !== sources.equipped)
      return blocked('equipment', 'Current gear changed since preview. Preview again before changing it.');
    for (const id of itemIds) {
      if (original[id] === sources[id]) continue;
      const current = owned.get(id);
      if ((writes['vault:' + id] && current?.location === 'vault') ||
        (writes['transfer:' + id] && current?.characterId === characterId) ||
        (writes['equip:' + characterId] && current?.characterId === characterId && current.location === 'equipped') ||
        (writes['equip:' + current?.characterId] && current?.location === 'inventory')) continue;
      return blocked('equipment', 'Item ' + id + ' moved since preview. Check its location and preview again.');
    }
  }
  if (!journal.data.sources) journal.data.sources = sources;

  // Only swap another character's equipped item for a specified, currently carried replacement.
  // Simulate the swap before validating the entire destination build.
  if (replacements.length && !preview && !byId) return blocked('source', 'Preview the replacements and approve the exact plan ID.');
  for (const { equippedId, replacementId } of replacements) {
    const from = owned.get(equippedId), to = owned.get(replacementId);
    const source = to?.characterId;
    if (!from || !to || !source || source === characterId || !itemIds.includes(equippedId) || itemIds.includes(replacementId)) {
      return blocked('source', 'Select a replacement carried by the other character.');
    }
    if (writes['equip:' + source] && to.location === 'equipped' && from.location !== 'equipped') continue;
    if (from.characterId !== source || from.location !== 'equipped' || to.location !== 'inventory' ||
      from.bucketHash !== to.bucketHash || sourceChanges.some(change => change.characterId === source)) {
      return blocked('source', 'Check the source slot and replacement. Only one swap per source character is supported per plan.');
    }
    const swap = await equipBuild(client, membership, source, [replacementId], true, profile);
    if (!swap.ready) return blocked('source', 'The source replacement cannot be equipped.');
    sourceChanges.push({ characterId: source, equippedId, replacementId, name: swap.plan[0].name });
    const equipped = profile.characterEquipment!.data![source].items;
    const carried = profile.characterInventories!.data![source].items;
    const a = equipped.findIndex(i => i.itemInstanceId === equippedId), b = carried.findIndex(i => i.itemInstanceId === replacementId);
    if (a < 0 || b < 0) return blocked('source', 'The source inventory has changed.');
    [equipped[a], carried[b]] = [carried[b], equipped[a]];
  }
  const equipment = await equipBuild(client, membership, characterId, itemIds, true, profile);
  if (!equipment.ready) return { status: 'blocked', stage: 'equipment', problems: equipment.problems };
  const prepare = () => planBuildSockets(client, membership, characterId, sockets, profile, itemIds, preview ? undefined : journal);
  let prepared = await prepare();
  if (!prepared.ready) return { status: 'blocked', stage: 'sockets', problems: prepared.problems };
  const previous = journal.data.previousPlugs;
  if (previous && prepared.plan.some(p => !p.alreadyInstalled && !writes[socketKey(p)] && previous[socketKey(p)] !== p.previousPlug))
    return blocked('sockets', 'A selected socket changed since preview. Inspect the item and preview again.');
  journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map(p => [socketKey(p), p.previousPlug]));
  const unavailable = prepared.plan.filter(p => p.canInsert === false && !p.alreadyInstalled);
  if (unavailable.length) return { status: 'blocked', stage: 'sockets', unavailable,
    reason: 'Bungie reports blocked options. Check unlocks or apply prerequisites separately and inspect again.' };
  if (preview) {
    const reserved = new Set((await journal.recent()).map(op => op.selection.slot));
    const emptySlots = profile.characterLoadouts?.data?.[characterId]?.loadouts.flatMap((row, i) =>
      occupied(row) || reserved.has(i + 1) ? [] : [i + 1]);
    await journal.persist();
    return { status: 'preview', gear: equipment.plan.map(p => ({ ...p,
      replaces: equippedBefore.find(i => gearSlots[i.bucketHash] === p.slot && i.itemInstanceId !== p.itemId)?.itemInstanceId })),
      sourceChanges, sockets: prepared.plan, slot, emptySlots, presets, appearance: presets && describeStyle(presets) };
  }
  await journal.persist();
  for (const swap of sourceChanges) {
    // Re-read the real source immediately before the approved swap.
    const live = await read();
    const items = listOwned(live);
    if (items.get(swap.equippedId)?.location !== 'equipped' || items.get(swap.equippedId)?.characterId !== swap.characterId ||
      items.get(swap.replacementId)?.location !== 'inventory' || items.get(swap.replacementId)?.characterId !== swap.characterId)
      return blocked('source', 'Source character changed. Preview again.');
    const applied = await equipBuild(client, membership, swap.characterId, [swap.replacementId], false, live, journal);
    if (!applied.complete) return { status: 'blocked', stage: 'source', ...applied };
  }
  if (sourceChanges.length) return { status: 'continue', stage: 'equipment', sourceChanges };
  const needsEquip = equipment.plan.some(({ from, needsTransfer }) => from !== 'equipped' || needsTransfer);
  if (needsEquip) {
    if (writes['equip:' + characterId]) return waiting('equipment');
    const applied = await equipBuild(client, membership, characterId, itemIds, false, profile, journal);
    if (!applied.complete) return { status: 'blocked', stage: 'equipment', ...applied };
    if (!byId || Date.now() >= deadline) return { status: 'continue', stage: 'sockets', equipped: true, slot };
    for (const wait of [200, 500, 1100]) {
      await delay(wait);
      profile = await read();
      const equipped = new Set(profile.characterEquipment?.data?.[characterId]?.items.map(i => i.itemInstanceId));
      if (itemIds.every(id => equipped.has(id))) break;
      if (wait === 1100) return waiting('equipment');
    }
    prepared = await prepare();
  }
  if (!prepared.ready || prepared.plan.some(p => !p.alreadyInstalled && p.canInsert === false))
    return { ...blocked('sockets', 'Check socket prerequisites before resuming.'), problems: prepared.problems };
  if (prepared.plan.some(p => !p.alreadyInstalled && journal.data.previousPlugs?.[socketKey(p)] !== p.previousPlug))
    return blocked('sockets', 'A selected socket changed after preview. Preview again.');
  if (prepared.pending.some(p => p.sent === 'sent')) return waiting('sockets', prepared.pending.length);
  const changed = await writeBuildSockets(client, membership, characterId, prepared.plan, byId ? 20 : 3, deadline, journal);
  if (changed.failed && writes[socketKey(changed.failed)] === 'sent')
    return waiting('sockets', prepared.pending.length + 1);
  if (changed.failed) return { status: 'blocked', stage: 'sockets', ...changed };
  if (prepared.pending.length && !changed.remaining)
    return { ...waiting('sockets', prepared.pending.length), changedSockets: changed.installed.length };
  if (changed.remaining || (changed.installed.length && Date.now() >= deadline)) {
    return { status: 'continue', stage: changed.remaining ? 'sockets' : 'verify',
      changedSockets: changed.installed.length, remainingSockets: changed.remaining, slot };
  }
  if (slot !== undefined) return save();
  let verification = await checkEquipped(client, membership, profile, characterId, expected);
  for (const wait of [400, 1000]) {
    if (verification.matches && !verification.inactiveSockets.length) break;
    await delay(wait);
    verification = await checkEquipped(client, membership, await read(), characterId, expected);
  }
  if (waitingOnSockets(verification)) return waiting('verify', verification.wrongSockets.length);
  return { status: verification.matches && !verification.inactiveSockets.length ? 'applied' : 'blocked',
    stage: 'verify', verification };
}
