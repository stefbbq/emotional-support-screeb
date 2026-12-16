import { BungieClient, BungieThrottle, type Definition, type Membership } from './bungie.ts';
import {
  gearSlots, gearSummary, inventoryComponents, itemDefinition, listOwned, occupied, postmasterBucket, requireCharacter, requireLoadout,
  type GearProfile, type ItemDetails, type OwnedItem,
} from './inventory.ts';
import { socketChoices, type SocketChange } from './sockets.ts';
import { inventory, catalogDefinition } from './search.ts';
import { planTransfers, type SpacePreferences, type VaultMove } from './vault.ts';
import { observation, observeGear, started, sendEquipment } from './equipment.ts';
import { dispatch, Journal, type Selection } from './operations.ts';
import { describeStyle, saveStyle, verifyLoadout } from './loadouts.ts';
import { assessPiece } from './armor-advice.ts';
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

interface EquipmentResult {
  plan: { itemId: string; slot: string; name?: string; from: string; fromCharacter?: string; needsTransfer: boolean }[];
  transfers?: { itemId: string; to: string }[];
  results?: import('./operations.ts').EquipAttempt['items'];
  release?: string[];
  vaultMoves?: VaultMove[];
  problems?: { itemId: string; reason: string }[];
  preview?: boolean; ready?: boolean; complete?: boolean; pending?: boolean;
  error?: string; reason?: string; recheckInventory?: boolean;
}
export async function equipBuild(client: BungieClient, membership: Membership, characterId: string,
  itemIds: string[], preview: boolean, snapshot?: GearProfile, journal?: Journal, planning?: SpacePreferences): Promise<EquipmentResult> {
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

  const currentGear = await Promise.all((profile.characterEquipment?.data?.[characterId]?.items ?? []).filter((item) => {
    const slot = gearSlots[item.bucketHash];
    return !!slot;
  }).map(async (item) => ({ item, definition: await client.definition(itemDefinition, item.itemHash) })));
  const retained = currentGear.filter(r => !buildSlots.has(gearSlots[r.item.bucketHash]));
  const release: string[] = [];
  for (const { item, definition } of currentGear) {
    const slot = gearSlots[item.bucketHash];
    const replacement = selection.find(p => p.slot === slot);
    if (!definition && selection.some(p => equipLimit(p.definition))) {
      problems.push({ itemId: item.itemInstanceId!, reason: 'Cannot verify the current ' + slot + ' equip limit. Refresh the preview.' });
      continue;
    }
    const limit = equipLimit(definition);
    if (limit && replacement && selection.some(p => p.slot !== slot && equipLimit(p.definition) === limit))
      release.push(replacement.item.itemInstanceId);
  }
  const unique = new Map<string, string | undefined>();
  for (const { item, definition } of [...selection, ...retained]) {
    const label = equipLimit(definition);
    if (!label) continue;
    if (unique.has(label)) {
      const bucket = definition?.inventory?.bucketTypeHash ?? item.bucketHash;
      const replacement = [...owned.values()].find(i => {
        if (i.location === 'equipped' || i.location === 'postmaster' ||
            (i.characterId !== characterId && ((i.transferStatus ?? 0) & 2))) return false;
        const alt = catalogDefinition(i.itemHash);
        return alt && alt.inventory?.bucketTypeHash === bucket && !equipLimit(alt) &&
          (alt.classType === 3 || alt.classType === character.classType);
      });
      const suggestion = replacement ? ' Consider ' + catalogDefinition(replacement.itemHash)?.displayProperties?.name +
        ' (' + replacement.itemInstanceId + ') and preview again.' : ' Select a compatible replacement and preview again.';
      problems.push({ itemId: item.itemInstanceId ?? '',
        reason: `This selection conflicts with ${unique.get(label) ?? 'another item'} in the final equipped set.` + suggestion });
    }
    unique.set(label, definition?.displayProperties?.name);
  }
  const plan = selection.map(({ item, definition, slot, moving }) => ({ itemId: item.itemInstanceId,
    name: definition.displayProperties?.name, slot, from: item.location, fromCharacter: item.characterId, needsTransfer: moving }));
  if (problems.length) return { preview, ready: false, plan, problems, release };
  const space = await planTransfers(client, profile, characterId, selection, journal?.data, planning);
  if (space.waiting) return { plan, pending: true, reason: space.waiting };
  if (space.problem) return { preview, ready: false, plan, problems: [space.problem], release };
  const vaultMoves = space.steps.flatMap(s => s.move ?? []);
  if (preview) return { preview, ready: true, plan, problems, release, vaultMoves };
  const log = journal ?? new Journal('direct', { membershipId: membership.membershipId,
    selection: { characterId, itemIds, sockets: [], overwrite: false }, expiresAt: Date.now() + 60000, writes: {} },
    { storePlan: async () => {}, getPlan: async () => undefined });

  const transfers: Array<{ itemId: string; to: string }> = [];
  try {
    for (const { item, move } of space.steps) {
      if (move) {
        // The approved item is pinned to this operation. Never choose a
        // substitute at execution, even if the player made other changes.
        if (!log.data.batchId || !log.data.vaultMoves?.includes(move))
          return { complete: false, plan, transfers, reason: 'Vault move requires an approved collection.' };
        const live = await client.profile<GearProfile>(membership, [...inventoryComponents, 206]);
        const current = listOwned(live);
        const incoming = current.get(item.itemInstanceId);
        const destination = log.data.selection.slot;
        if (destination && log.data.sources?.slot !== JSON.stringify(requireLoadout(live, characterId, destination)))
          return { complete: false, plan, transfers, reason: 'Destination changed before vaulting ' + move.name + '. Preview again.' };
        if (!incoming || incoming.itemHash !== item.itemHash || incoming.location !== item.location ||
            incoming.characterId !== item.characterId || ((incoming.transferStatus ?? 0) & 3))
          return { complete: false, plan, transfers, reason: move.incoming + ' changed location or transfer eligibility. Preview again.' };
        const remaining = selection.filter(s => !transfers.some(t => t.itemId === s.item.itemInstanceId && t.to === characterId));
        const recheck = await planTransfers(client, live, characterId, remaining, log.data);
        const carried = current.get(move.itemId);
        if (!carried || recheck.problem || !recheck.steps.some(s => s.move === move))
          return { complete: false, plan, transfers, reason: recheck.problem?.reason ?? 'Inventory changed before vaulting ' + move.name + '. Preview again.' };
        await transfer(client, membership, carried, characterId, true, log);
        transfers.push({ itemId: move.itemId, to: 'vault' });
        const updated = await client.profile<GearProfile>(membership, inventoryComponents);
        const afterTransfer = listOwned(updated);
        if (afterTransfer.get(move.itemId)?.location !== 'vault')
          return { complete: false, pending: true, plan, transfers, reason: 'Checking whether ' + move.name + ' reached the vault.' };
        (log.data.vaulted ??= []).push(move.itemId);
        await log.persist();
        const source = afterTransfer.get(item.itemInstanceId);
        if (!source || source.location !== item.location || source.characterId !== item.characterId)
          return { complete: false, plan, transfers, reason: move.incoming + ' moved while clearing inventory. Preview again.' };
      }
      if (item.location === 'inventory' && item.characterId) {
        await transfer(client, membership, item, item.characterId, true, log);
        transfers.push({ itemId: item.itemInstanceId, to: 'vault' });
        await delay(250);
      }
      await transfer(client, membership, item, characterId, false, log);
      transfers.push({ itemId: item.itemInstanceId, to: characterId });
      await delay(250);
    }
    const result = await sendEquipment(client, membership, characterId, plan, release, log);
    if (!result.complete || !release.length) return { ...result, plan, transfers };
    const after = await client.profile<GearProfile>(membership, inventoryComponents);
    const slots = observation(after, characterId).slots;
    if (!release.every(id => slots[plan.find(p => p.itemId === id)!.slot] === id))
      return { ...result, complete: false, pending: true, plan, transfers,
        reason: 'Verifying the replacement before equipping the new Exotic.' };
    const rest = await equipBuild(client, membership, characterId, itemIds, false, after, log);
    return { ...rest, transfers: [...transfers, ...(rest.transfers ?? [])], results: [...result.results, ...(rest.results ?? [])] };
  } catch (error) {
    const uncertain = vaultMoves.find(m => log.data.writes['vault:' + m.itemId] && !log.data.vaulted?.includes(m.itemId));
    if (uncertain) return { complete: false, pending: true, plan, transfers,
      reason: 'Checking the vault for ' + uncertain.name + ' after an uncertain response. No repeat transfer.' };
    return { complete: false, plan, transfers, error: message(error), recheckInventory: true };
  }
}

function equipLimit(definition?: Definition) {
  const block = definition?.equippingBlock;
  if (block?.uniqueLabelHash && block.uniqueLabelHash !== 2166136261) return String(block.uniqueLabelHash);
  if (block?.uniqueLabel) return block.uniqueLabel;
  if (definition?.inventory?.tierType === 6 || definition?.inventory?.tierTypeName === 'Exotic')
    return definition.itemType === 2 ? '761097285' : '4017842899';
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
  const armor = [];
  for (const [itemId, row] of loaded) {
    const requested = changes.filter(c => c.itemId === itemId && armorMod(c.plugHash) &&
      row.item.sockets?.data?.sockets[c.socketIndex]?.plugHash !== c.plugHash);
    if (requested.length && row.definition?.itemType === 2 && !deferred.has(itemId)) {
      const report = await assessPiece(client, membership, characterId, profile, itemId, row.item, row.definition,
        requested, plannedItems, !journal);
      armor.push(report);
      if (report.issues.includes('unverified_cost'))
        problems.push({ itemId, reason: 'Cannot verify the armor mod energy budget. Inspect the item before applying.' });
    }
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
  return { ready: problems.length === 0, plan, problems, pending, armor };
}

export async function setBuildSockets(client: BungieClient, membership: Membership, characterId: string,
  changes: SocketChange[], preview: boolean) {
  const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, 103, 300, 304, 305]);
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
  const installed: typeof pending = [];
  const deferred = new Set<string>();
  let nextWriteAt = 0;
  const insert = (change: SocketChange) => dispatch(client, journal, socketKey(change), '/Destiny2/Actions/Items/InsertSocketPlugFree/', {
    characterId, membershipType: membership.membershipType, itemId: change.itemId,
    plug: { socketArrayType: 0, socketIndex: change.socketIndex, plugItemHash: change.plugHash },
  });
  for (const change of pending.slice(0, maxWrites)) {
    if (Date.now() >= deadline || nextWriteAt >= deadline) break;
    if (deferred.has(change.itemId)) continue;
    try {
      const wait = nextWriteAt - Date.now();
      if (wait > 0) await delay(wait);
      // Wait for an energy-releasing swap to become visible before a
      // dependent increase. Unrelated pieces may continue in this slice.
      if (change.mod && change.mod.delta > 0) {
        const freed = installed.filter(p => p.itemId === change.itemId && p.mod && p.mod.delta < 0);
        if (freed.length) {
          const live = await client.item<ItemDetails>(membership, change.itemId, [305, 310]);
          const sockets = live.sockets?.data?.sockets;
          if (freed.some(p => sockets?.[p.socketIndex]?.plugHash !== p.plugHash)) {
            deferred.add(change.itemId);
            continue;
          }
          const current = sockets?.[change.socketIndex];
          const choice = live.reusablePlugs?.data?.plugs[change.socketIndex]?.find(c => c.plugItemHash === change.plugHash);
          if (current?.plugHash !== change.previousPlug || current?.isEnabled === false ||
              choice?.canInsert === false || choice?.insertFailIndexes?.length)
            throw new Error('Mod eligibility changed after freeing energy. Inspect the piece before continuing.');
        }
      }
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
  return { complete: remaining === 0, installed, remaining, waitingForEnergy: deferred.size,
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
  return { observed: observation(profile, characterId), matches: !missingItems.length && !wrongSockets.length && !inactiveSockets.length, missingItems, wrongSockets, inactiveSockets };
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
  const pending = (reason: string, verification?: Awaited<ReturnType<typeof checkEquipped>>) =>
    ({ saved: false, outcome: 'waiting' as const, verification, reason, retryAfterMs: 2000, snapshotSent: false });
  let profile = await read();
  if (!observeGear(journal.data, profile)) return pending('Equipment read is stale or inconsistent. Checking again before saving.');
  const row = guard(profile);
  const presets = await saveStyle(client, profile, characterId, slot, journal);
  const gearIds = (p: GearProfile) => (p.characterEquipment?.data?.[characterId]?.items ?? [])
    .flatMap(i => i.itemInstanceId && (gearSlots[i.bucketHash] || expected?.itemIds?.includes(i.itemInstanceId))
      ? [i.itemInstanceId] : []).sort();
  const selection = expected ?? { itemIds: gearIds(profile) };
  const unexpected = (p: GearProfile) => journal.data.startGear &&
    Object.entries(observation(p, characterId).slots).some(([slot, id]) =>
      journal.data.startGear![slot] !== id && !selection.itemIds?.includes(id));
  let verification;
  for (const wait of journal.data.batchId ? [0] : [0, 400, 1000]) {
    if (wait) {
      await delay(wait);
      profile = await read();
      if (!observeGear(journal.data, profile)) return pending('Waiting for a consistent equipment read.', verification);
    }
    if (unexpected(profile)) return { saved: false, outcome: 'failed', verification,
      reason: 'Unexpected gear equipped. Preview again before saving.' };
    verification = await checkEquipped(client, membership, profile, characterId, selection);
    if (verification.matches && !verification.inactiveSockets.length) break;
  }
  if (verification?.missingItems.length && started(journal.data, characterId) &&
      verification.missingItems.every(id => Object.values(journal.data.startGear ?? {}).includes(id) ||
        journal.data.equips?.some(a => a.items.some(i => i.itemId === id)) || journal.data.writes['equip:' + characterId]))
    return pending('Equipped gear has not converged. No snapshot sent.', verification);
  if (!verification?.matches || verification.inactiveSockets.length) return { saved: false, outcome: 'failed', verification,
    reason: 'Requested gear or sockets are not active. No snapshot was sent.' };
  const savedItems = gearIds(profile);
  profile = await read();
  if (!observeGear(journal.data, profile)) return pending('Final equipment read is inconsistent. No snapshot sent.', verification);
  const fresh = guard(profile);
  if (started(journal.data, characterId) && selection.itemIds?.some(id => !gearIds(profile).includes(id)) &&
      Object.entries(observation(profile, characterId).slots).every(([slot, id]) =>
        journal.data.startGear?.[slot] === id || savedItems.includes(id)))
    return pending('Final check still shows earlier equipment. No snapshot sent.', verification);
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
  return { ...await verifyLoadout(client, membership, journal, !journal.data.batchId), verification,
    replacedExisting: occupied(row), verifiedAgainst: expected ? 'requested selection' : 'current equipment only' };
}

export async function applyBuild(client: BungieClient, membership: Membership, args: Selection & { preview: boolean },
  journal: Journal, byId: boolean, planning?: SpacePreferences) {
  const deadline = Date.now() + 12_000;
  const { characterId, itemIds, sockets, slot, overwrite, preview, replacements = [] } = args;
  const writes = journal.data.writes;
  const expected = { itemIds, sockets };
  const blocked = (stage: string, reason: string) => ({ status: 'blocked', stage, reason, writes });
  const waiting = (stage: string, pendingSockets = 0, detail?: string) => ({
    status: 'continue', stage, slot, waitingForReadback: true, retryAfterMs: 2000, pendingSockets,
    remainingSockets: sockets.filter(s => !writes[socketKey(s)] &&
      journal.data.previousPlugs?.[socketKey(s)] !== s.plugHash).length,
    reason: detail ?? (pendingSockets ? 'Checking ' + pendingSockets + ' socket changes. No snapshot sent.' :
      'Waiting for equipped gear to match the requested items. No snapshot sent.'),
    snapshotSent: false,
    next: 'Continue this same plan after the indicated delay. Do not repeat writes or start a new plan.',
  });
  const waitingOnSockets = (verification?: Awaited<ReturnType<typeof checkEquipped>>) =>
    verification && !verification.missingItems.length && !verification.inactiveSockets.length &&
    verification.wrongSockets.length && verification.wrongSockets.every(s =>
      writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] === s.observed);
  const save = async () => {
    const result = await saveBuild(client, membership, characterId, slot!, overwrite, expected, journal);
    if (result.outcome === 'waiting') return waiting('verify', 0, result.reason);
    if (!writes.save && journal.data.batchId && result.verification?.inactiveSockets.length &&
        result.verification.inactiveSockets.every(s => writes[socketKey(s)]))
      return waiting('verify', result.verification.inactiveSockets.length, 'Checking whether the inserted sockets are active. No snapshot sent.');
    if (!writes.save && result.outcome === 'failed' && waitingOnSockets(result.verification))
      return waiting('verify', result.verification!.wrongSockets.length);
    return { status: result.outcome === 'confirmed' ? 'saved' : result.outcome === 'failed' ? 'blocked' : result.outcome,
      stage: 'save', ...result };
  };
  // A save guard already saw the approved set. During lag, re-read only
  // equipment, destination and requested plugs. Never re-plan a transfer.
  if (!preview && (writes.save || (journal.data.batchId && journal.data.verifyOnly))) return save();
  if (sockets.some(({ itemId }) => !itemIds.includes(itemId))) {
    return blocked('preview', 'Every socket change must target an item included in the build.');
  }
  const read = () => client.profile<GearProfile>(membership, [...inventoryComponents, 206, 305,
    ...(preview && sockets.some(s => armorMod(s.plugHash)) ? [103, 300, 304] : [])]);
  let profile = await read();
  if (!preview && !observeGear(journal.data, profile)) {
    profile = await read();
    if (!observeGear(journal.data, profile)) return waiting('equipment', 0, 'Ignoring a stale or conflicting equipment read.');
  }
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
    if (!started(journal.data, characterId) && original.equipped !== sources.equipped)
      return blocked('equipment', 'Current gear changed since preview. Preview again before changing it.');
    if (journal.data.startGear && started(journal.data, characterId)) {
      for (const [slotName, id] of Object.entries(observation(profile, characterId).slots)) {
        if (journal.data.startGear[slotName] !== id && !itemIds.includes(id))
          return blocked('equipment', 'Unexpected ' + slotName + ' equipped. Preview the new gear before continuing.');
      }
    }
    for (const id of itemIds) {
      if (original[id] === sources[id]) continue;
      const current = owned.get(id);
      if ((writes['vault:' + id] && current?.location === 'vault') ||
        (writes['transfer:' + id] && current?.characterId === characterId) ||
        (started(journal.data, characterId) && current?.characterId === characterId && current.location === 'equipped') ||
        (current?.characterId && original[id] === current.characterId + '/equipped' &&
          started(journal.data, current.characterId) && current.location === 'inventory')) continue;
      return blocked('equipment', 'Item ' + id + ' moved since preview. Check its location and preview again.');
    }
  }
  if (!journal.data.sources) {
    journal.data.sources = sources;
    journal.data.startGear = observation(profile, characterId).slots;
  }

  // Only swap another character's equipped item for a specified, currently carried replacement.
  // Simulate the swap before validating the entire destination build.
  if (replacements.length && !preview && !byId) return blocked('source', 'Preview the replacements and approve the exact plan ID.');
  for (const { equippedId, replacementId } of replacements) {
    const from = owned.get(equippedId), to = owned.get(replacementId);
    const source = to?.characterId;
    if (!from || !to || !source || source === characterId || !itemIds.includes(equippedId) || itemIds.includes(replacementId)) {
      return blocked('source', 'Select a replacement carried by the other character.');
    }
    if (started(journal.data, source) && to.location === 'equipped' && from.location !== 'equipped') continue;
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
  if (!preview && started(journal.data, characterId)) {
    const outstanding = itemIds.filter(id => owned.get(id)?.location !== 'equipped');
    if (outstanding.length && writes['equip:' + characterId])
      return waiting('equipment', 0, 'Earlier equip has no item results. Checking equipment without repeating it.');
    for (const id of outstanding) {
      const last = journal.data.equips?.filter(a => a.characterId === characterId).flatMap(a => a.items).findLast(i => i.itemId === id);
      if (last && (last.code === 1 || last.code === undefined))
        return waiting('equipment', 0, (last.name ?? id) + (last.code === 1 ? ' accepted.' : ' delivery uncertain.') +
          ' Verifying equipment without repeating the write.');
    }
  }
  if (!preview && journal.data.vaultMoves?.length) {
    for (const move of journal.data.vaultMoves) {
      if (!writes['vault:' + move.itemId] || journal.data.vaulted?.includes(move.itemId)) continue;
      if (owned.get(move.itemId)?.location === 'vault') (journal.data.vaulted ??= []).push(move.itemId);
    }
  }
  const equipment = await equipBuild(client, membership, characterId, itemIds, true, profile, journal, planning);
  if (equipment.pending) return waiting('transfer', 0, equipment.reason);
  if (!equipment.ready) return { status: 'blocked', stage: 'equipment', problems: equipment.problems };
  const prepare = () => planBuildSockets(client, membership, characterId, sockets, profile, itemIds, preview ? undefined : journal);
  let prepared = await prepare();
  if (!prepared.ready) return { status: 'blocked', stage: 'sockets', armor: prepared.armor, problems: prepared.problems };
  const previous = journal.data.previousPlugs;
  if (previous && prepared.plan.some(p => !p.alreadyInstalled && !writes[socketKey(p)] && previous[socketKey(p)] !== p.previousPlug))
    return blocked('sockets', 'A selected socket changed since preview. Inspect the item and preview again.');
  journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map(p => [socketKey(p), p.previousPlug]));
  const unavailable = prepared.plan.filter(p => p.canInsert === false && !p.alreadyInstalled);
  if (unavailable.length) return { status: 'blocked', stage: 'sockets', unavailable,
    reason: 'Bungie reports blocked options. Check unlocks or apply prerequisites separately and inspect again.' };
  if (preview) {
    if (planning && journal.data.batchId) journal.data.vaultMoves = equipment.vaultMoves;
    const reserved = new Set((await journal.recent()).map(op => op.selection.slot));
    const emptySlots = profile.characterLoadouts?.data?.[characterId]?.loadouts.flatMap((row, i) =>
      occupied(row) || reserved.has(i + 1) ? [] : [i + 1]);
    await journal.persist();
    return { status: 'preview', vaultMoves: equipment.vaultMoves, armor: prepared.armor, releaseFirst: equipment.release, before: target && occupied(target) ? describeStyle(target) : undefined, gear: equipment.plan.map(p => ({ ...p,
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
    if (applied.pending) return waiting('source', 0, applied.reason);
    if (!applied.complete) return { status: 'blocked', stage: 'source', ...applied };
  }
  if (sourceChanges.length) return { status: 'continue', stage: 'equipment', sourceChanges };
  const needsEquip = equipment.plan.some(({ from, needsTransfer }) => from !== 'equipped' || needsTransfer);
  if (needsEquip) {
    const applied = await equipBuild(client, membership, characterId, itemIds, false, profile, journal);
    if (applied.pending) return waiting('equipment', 0, applied.reason);
    if (!applied.complete) return { status: 'blocked', stage: 'equipment', ...applied };
    if (!byId || Date.now() >= deadline) return { status: 'continue', stage: 'sockets', equipped: true, slot };
    for (const wait of journal.data.batchId ? [0] : [0, 500, 1100]) {
      if (wait) await delay(wait);
      profile = await read();
      if (!observeGear(journal.data, profile)) {
        if (!journal.data.batchId && wait !== 1100) continue;
        profile = await read();
        if (!observeGear(journal.data, profile)) return waiting('equipment', 0, 'Rechecking a conflicting equipment read.');
      }
      const equipped = new Set(profile.characterEquipment?.data?.[characterId]?.items.map(i => i.itemInstanceId));
      if (itemIds.every(id => equipped.has(id))) break;
      if (journal.data.batchId || wait === 1100) return waiting('equipment');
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
  if (changed.waitingForEnergy) return { ...waiting('sockets', changed.waitingForEnergy,
    'Checking that lower-cost mods have freed energy before inserting dependent mods.'), changedSockets: changed.installed.length };
  if (prepared.pending.length && !changed.remaining)
    return { ...waiting('sockets', prepared.pending.length), changedSockets: changed.installed.length };
  if (changed.remaining || (changed.installed.length && Date.now() >= deadline)) {
    return { status: 'continue', stage: changed.remaining ? 'sockets' : 'verify',
      changedSockets: changed.installed.length, remainingSockets: changed.remaining, slot };
  }
  if (slot !== undefined) {
    if (journal.data.batchId) journal.data.verifyOnly = true;
    return save();
  }
  let verification = await checkEquipped(client, membership, profile, characterId, expected);
  for (const wait of [400, 1000]) {
    if (verification.matches && !verification.inactiveSockets.length) break;
    await delay(wait);
    verification = await checkEquipped(client, membership, await read(), characterId, expected);
  }
  if (verification.missingItems.length && started(journal.data, characterId)) return waiting('equipment');
  if (waitingOnSockets(verification)) return waiting('verify', verification.wrongSockets.length);
  return { status: verification.matches && !verification.inactiveSockets.length ? 'applied' : 'blocked',
    stage: 'verify', verification };
}
