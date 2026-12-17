import type { BungieClient, Membership } from '../../domain/game.ts';
import { gearSlots, inventoryComponents, listOwned, occupied, requireLoadout, type GearProfile } from '../../domain/inventory/inventory.ts';
import type { SpacePreferences } from '../planning/vault.ts';
import { observation, observeGear, started } from './equipment.ts';
import type { Journal, Selection } from './operations.ts';
import { describeStyle, saveStyle } from './loadouts.ts';
import { armorMod } from '../planning/armor.ts';
import { delay } from '../../shared/runtime.ts';
import { equipBuild } from './equip.ts';
import { checkEquipped, saveBuild } from './save.ts';
import { planBuildSockets, writeBuildSockets, socketKey } from './change-sockets.ts';

export async function applyBuild(client: BungieClient, membership: Membership, args: Selection & { preview: boolean },
  journal: Journal, byId: boolean, planning?: SpacePreferences) {
  // Background slices are independent of the MCP request timeout. Keep
  // checking cancellation and approval at each journaled mutation.
  const deadline = Date.now() + (journal.data.batchId && !args.preview ? 24_000 : 12_000);
  const { characterId, itemIds, sockets, slot, overwrite, preview, replacements = [] } = args;
  const writes = journal.data.writes;
  const expected = { itemIds, sockets };
  const blocked = (stage: string, reason: string) => ({ status: 'blocked', stage, reason, writes });
  const waiting = (stage: string, pendingSockets = 0, detail?: string, priorSocketRead = false) => ({
    priorSocketRead,
    status: 'continue', stage, slot, waitingForReadback: true, retryAfterMs: 2000, pendingSockets,
    remainingSockets: sockets.filter(s => !writes[socketKey(s)] &&
      journal.data.previousPlugs?.[socketKey(s)] !== s.plugHash).length,
    reason: detail ?? (pendingSockets ? 'Checking ' + pendingSockets + (pendingSockets===1 ? ' pending socket change.' : ' pending socket changes.') :
      'Waiting for equipped gear to match the requested items. No snapshot sent.'),
    snapshotSent: false,
    next: 'Continue this same plan after the indicated delay. Do not repeat writes or start a new plan.',
  });
  const waitingOnSockets = (verification?: Awaited<ReturnType<typeof checkEquipped>>) =>
    verification && !verification.missingItems.length && !verification.inactiveSockets.length &&
    verification.wrongSockets.length && verification.wrongSockets.every(s =>
      (writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] === s.observed) ||
      (s.observed!==null && journal.data.socketHistory?.[socketKey(s)]?.includes(s.observed)));
  const save = async (initial?: GearProfile) => {
    const result = await saveBuild(client, membership, characterId, slot!, overwrite, expected, journal, initial);
    if (result.outcome === 'waiting') return waiting('verify', 0, result.reason);
    if (!writes.save && journal.data.batchId && result.verification?.inactiveSockets.length &&
        result.verification.inactiveSockets.every(s => writes[socketKey(s)]))
      return waiting('verify', result.verification.inactiveSockets.length, 'Checking whether the inserted sockets are active. No snapshot sent.');
    if (!writes.save && result.outcome === 'failed' && waitingOnSockets(result.verification))
      return waiting('verify', result.verification!.wrongSockets.length, undefined,
        result.verification!.wrongSockets.some(s=>s.observed!=null && journal.data.socketHistory?.[socketKey(s)]?.includes(s.observed)));
    return { status: result.outcome === 'confirmed' ? 'saved' : result.outcome === 'failed' ? 'blocked' : result.outcome,
      stage: 'save', ...result };
  };
  if (!preview && journal.data.reconcileDirect && slot && !writes.save) {
    const direct = (await journal.recent()).filter(op=>!op.batchId && !op.customization && op.selection.slot===slot &&
      (op.submittedAt ?? 0) >= (journal.data.lastWriteAt ?? 0)).sort((a,b)=>(b.submittedAt ?? 0)-(a.submittedAt ?? 0))[0];
    if (direct?.savedItems && direct.savedItems.length===itemIds.length && itemIds.every(id=>direct.savedItems!.includes(id)) &&
        direct.presets && journal.data.presets && direct.presets.nameHash === journal.data.presets.nameHash &&
        direct.presets.colorHash === journal.data.presets.colorHash && direct.presets.iconHash === journal.data.presets.iconHash) {
      // Adopt the original intent only. The normal readback verifies this queue's items, style and plugs.
      writes.save = direct.writes.save;
      Object.assign(journal.data,{savedItems:direct.savedItems, submittedAt:direct.submittedAt, beforeMint:direct.beforeMint});
      await journal.persist();
    }
    delete journal.data.reconcileDirect;
  }
  // A save guard already saw the approved set. During lag, re-read only
  // equipment, destination and requested plugs. Never re-plan a transfer.
  // Acknowledgement ends dispatch, never verification. In particular, don't
  // require seven independent GetItem caches to converge before running the
  // actual save guard. Unknown writes still go through reconciliation.
  if (!preview && slot && journal.data.batchId && !writes.save &&
      sockets.some(s=>writes[socketKey(s)]==='accepted') &&
      sockets.every(s=>writes[socketKey(s)]==='accepted' ||
        (!writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)]===s.plugHash))) {
    journal.data.verifyOnly = true;
  }
  if (!preview && (writes.save || (journal.data.batchId && journal.data.verifyOnly))) return save();
  if (sockets.some(({ itemId }) => !itemIds.includes(itemId))) {
    return blocked('preview', 'Every socket change must target an item included in the build.');
  }
  const read = () => client.profile<GearProfile>(membership, [...inventoryComponents, 206, 305,
    ...(preview && sockets.some(s => armorMod(s.plugHash)) ? [103, 300, 304] : [])],preview?'approval':undefined);
  // Never poll a faster equipment endpoint while transfers, a replacement
  // or a refused item still require a full inventory. That would keep moving
  // the timestamp ahead of the inventory we need in order to make progress.
  // Character/profile plug sets come back with ItemSockets (305).
  // Gear-only checks omit them, but both socket execution paths need them.
  const equipComponents = sockets.length ? [200,205,206,305,300,310] : [200,205,206];
  const submitted = new Set([
    ...Object.values(journal.data.startGear ?? {}),
    ...(journal.data.equips ?? []).filter(a=>a.characterId===characterId)
      .flatMap(a=>a.items.filter(i=>i.code===1 || i.code===undefined).map(i=>i.itemId)),
  ]);
  if (!preview && journal.data.batchId && started(journal.data,characterId) && slot &&
      itemIds.every(id=>submitted.has(id))) {
    const check = await client.profile<GearProfile>(membership,equipComponents);
    const slots = observation(check,characterId).slots;
    if (!observeGear(journal.data,check)) return waiting('equipment',0,'Checking a conflicting equipment update.');
    if (Object.entries(slots).some(([name,id])=>journal.data.startGear?.[name]!==id && !itemIds.includes(id)))
      return blocked('equipment', 'Unexpected gear equipped. Preview again before changing it.');
    if (!itemIds.every(id=>Object.values(slots).includes(id))) return waiting('equipment');
    if (!sockets.length) {
      journal.data.verifyOnly = true;
      return save(check);
    }
    if (JSON.stringify(requireLoadout(check,characterId,slot))!==journal.data.sources?.slot)
      return blocked('save','Destination changed since preview.');
    const prepared = await planBuildSockets(client,membership,characterId,sockets,check,itemIds,journal);
    return finishSockets(prepared,check,true);
  }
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
  if (!preview) {
    for (const move of [...journal.data.vaultMoves ?? [],...journal.data.automaticMoves ?? []]) {
      if (!writes['vault:' + move.itemId] || journal.data.vaulted?.includes(move.itemId)) continue;
      if (owned.get(move.itemId)?.location !== 'vault')
        return waiting('transfer', 0, 'Checking whether ' + move.name + ' reached the vault.');
      (journal.data.vaulted ??= []).push(move.itemId);
    }
  }
  const equipment = await equipBuild(client, membership, characterId, itemIds, true, profile, journal, planning);
  if (equipment.pending) return waiting('transfer', 0, equipment.reason);
  if (!equipment.ready) return { status: 'blocked', stage: 'equipment', problems: equipment.problems, proposedMoves:equipment.proposedMoves };
  const prepare = () => planBuildSockets(client, membership, characterId, sockets, profile, itemIds, preview ? undefined : journal);
  let prepared = await prepare();
  if (prepared.lagging) return waiting('sockets',0,prepared.lagging,true);
  if (!prepared.ready) return { status: 'blocked', stage: 'sockets', reason: socketProblem(prepared), armor: prepared.armor, problems: prepared.problems };
  const conflict = checkSocketSources(prepared,profile);
  if (conflict) return conflict;
  journal.data.previousPlugs ??= Object.fromEntries(prepared.plan.map(p => [socketKey(p), p.previousPlug]));
  const unavailable = prepared.plan.filter(p => p.canInsert === false && !p.alreadyInstalled);
  if (unavailable.length) return { status: 'blocked', stage: 'sockets', unavailable,
    reason: socketProblem(prepared) };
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
    if (journal.data.batchId && slot && !sockets.length) {
      journal.data.verifyOnly = true;
      return save();
    }
    if (!byId || Date.now() >= deadline) return { status: 'continue', stage: 'sockets', equipped: true, slot };
    for (const wait of journal.data.batchId ? [0] : [0, 500, 1100]) {
      if (wait) await delay(wait);
      profile = journal.data.batchId ? await client.profile<GearProfile>(membership,equipComponents) : await read();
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
  return finishSockets(prepared,profile,needsEquip);

  function checkSocketSources(prepared:Awaited<ReturnType<typeof planBuildSockets>>, live:GearProfile) {
    const previous = journal.data.previousPlugs;
    if (!previous) return;
    for (const p of prepared.plan) {
      const key = socketKey(p);
      if (p.alreadyInstalled || writes[key] || previous[key]===p.previousPlug) continue;
      const label = (p.name ?? 'Item '+p.itemId) + ' socket ' + p.socketIndex;
      const reported = live.itemComponents?.sockets?.data?.[p.itemId]?.sockets[p.socketIndex];
      // A previous slot can be confirmed before GetItem catches up. Require
      // agreement on a later pass, never authorize a change from a conflict.
      if (journal.data.batchId && reported && (reported.plugHash ?? null)!==p.previousPlug)
        return waiting('sockets', 0, label + ' has conflicting readings. Checking again before changing it.');
      const describe = (hash?:number|null) => armorMod(hash)?.name ?? (hash ? String(hash) : 'empty');
      return blocked('sockets', label + ' changed since preview. Expected ' + describe(previous[key]) +
        ', found ' + describe(p.previousPlug) + '. Preview again before applying ' + describe(p.plugHash) + '.');
    }
  }

  function socketProblem(prepared:Awaited<ReturnType<typeof planBuildSockets>>) {
    const p = prepared.problems[0];
    const denied = prepared.plan.find(c=>!c.alreadyInstalled && c.canInsert===false);
    const issue = p ?? denied;
    if (!issue) return 'Check socket prerequisites before resuming.';
    const name = ('name' in issue && issue.name) || 'Item ' + issue.itemId;
    const position = 'socketIndex' in issue ? ' socket ' + issue.socketIndex : '';
    const plug = 'plugHash' in issue ? armorMod(issue.plugHash)?.name ?? String(issue.plugHash) : '';
    return name + position + (plug ? ' (' + plug + ')' : '') + '. ' + (p?.reason ?? 'Bungie reports this option is blocked.');
  }

  async function finishSockets(prepared:Awaited<ReturnType<typeof planBuildSockets>>, profile:GearProfile, needsEquip:boolean) {
    if (prepared.lagging) return waiting('sockets',0,prepared.lagging,true);
    if (!prepared.ready || prepared.plan.some(p => !p.alreadyInstalled && p.canInsert === false))
      return { ...blocked('sockets', socketProblem(prepared)), problems: prepared.problems };
    const conflict = checkSocketSources(prepared,profile);
    if (conflict) return conflict;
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
      return save(!needsEquip && !sockets.length && journal.data.batchId ? profile : undefined);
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
}
