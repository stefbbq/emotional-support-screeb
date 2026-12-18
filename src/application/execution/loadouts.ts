import { BungieThrottle, PendingProfile, ProfileReadError, type BungieClient, type Membership } from '../../domain/game.ts';
import { itemDefinition, occupied, requireLoadout, type GearProfile } from '../../domain/inventory/inventory.ts';
import { dispatch, type Journal, type Operation } from './operations.ts';
import { catalogName } from '../planning/search.ts';

export * from '../../domain/loadouts/style.ts';
import { chooseStyle, describeStyle, elementOf } from '../../domain/loadouts/style.ts';

export async function saveStyle(client: BungieClient, profile: GearProfile, characterId: string, slot: number,
  journal?: Journal, selected: string[] = []) {
  const row = requireLoadout(profile, characterId, slot);
  const recent = await journal?.recent() ?? [];
  if (recent.some(op => op.selection.slot === slot && (!occupied(row) || !op.completed)))
    throw new Error('A recent save reserves that slot. Verify it before choosing another empty slot.');
  const p = await client.loadoutPresets();
  const data = journal?.data;
  if (data?.presets) {
    const validated = chooseStyle(p, row, [], undefined, { name: String(data.presets.nameHash),
      icon: String(data.presets.iconHash), color: String(data.presets.colorHash) });
    return validated;
  }
  const list = profile.characterLoadouts!.data![characterId].loadouts;
  const used = [...list.filter((r, i) => i !== slot - 1 && occupied(r)).map(r => r.nameHash), ...recent.filter(r => r.selection.slot !== slot).flatMap(r => r.presets?.nameHash ?? [])];
  const all = [...(profile.characterEquipment?.data?.[characterId]?.items ?? []),
    ...(profile.characterInventories?.data?.[characterId]?.items ?? [])];
  const sub = all.find(i => i.bucketHash === 3284755031 && selected.includes(i.itemInstanceId!))
    ?? profile.characterEquipment?.data?.[characterId]?.items.find(i => i.bucketHash === 3284755031);
  const subclass = sub && (catalogName(sub.itemHash) ??
    (await client.definition(itemDefinition, sub.itemHash))?.displayProperties?.name);
  const theme = elementOf(subclass);
  if (sub && !subclass && !data?.selection.appearance?.name && (data?.selection.overwrite || !data?.selection.appearance?.preserve))
    throw new Error('Subclass data unavailable. Preview again or choose an explicit name.');
  const requested = data?.selection.expectedSubclass;
  if (requested && ![subclass, theme].some(s => s?.toLowerCase() === requested.toLowerCase()))
    throw new Error('Expected ' + requested + ' but found ' + (subclass ?? 'an unverified subclass') + '. No snapshot was sent.');
  const result = chooseStyle(p, row, used, theme, data?.selection.appearance, data?.selection.overwrite ? false : (data?.selection.appearance?.preserve ?? !theme));
  if (data) data.presets = result;
  return result;
}

export function freshness(profile: GearProfile, op: Operation) {
  const time = Date.parse(profile.responseMintedTimestamp ?? '');
  const before = Date.parse(op.beforeMint ?? '');
  return { profileMintedAt: profile.responseMintedTimestamp, submittedAt: op.submittedAt,
    freshness: !Number.isFinite(time) ? 'unknown' : time <= before || time < (op.submittedAt ?? 0) ? 'stale' : 'newer' };
}

export async function verifyLoadout(client: BungieClient, member: Membership, journal: Journal, poll = false) {
  const op = journal.data;
  const { characterId, slot, sockets } = op.selection;
  if (!slot || !op.writes.save || !op.savedItems?.length) throw new Error('No submitted loadout change for this plan.');
  const base = { operationId: journal.id, characterId, slot, action: op.customization ? 'customize' : 'snapshot',
    appearance: op.presets && describeStyle(op.presets), expiresAt: op.expiresAt };
  let observed: ReturnType<typeof freshness> | undefined;
  let reason = 'Slot update has not appeared yet.';
  for (const wait of poll ? [0, 650, 1700] : [0]) {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    try {
      const profile = await client.profile<GearProfile>(member, [200, 206]);
      observed = freshness(profile, op);
      const row = requireLoadout(profile, characterId, slot);
      if (observed.freshness === 'stale') { reason = 'The profile predates the change.'; continue; }
      if (!op.savedItems.every(id => row.items.some(i => i.itemInstanceId === id))) {
        reason = occupied(row) ? 'The slot shows different items.' : 'The profile still shows an empty slot.';
        continue;
      }
      if (op.presets && (row.nameHash !== op.presets.nameHash || row.iconHash !== op.presets.iconHash ||
        row.colorHash !== op.presets.colorHash)) { reason = 'The slot does not show the selected appearance yet.'; continue; }
      const reported = sockets.filter(s => row.items.find(i => i.itemInstanceId === s.itemId)?.plugItemHashes?.length);
      if (reported.some(s => !row.items.find(i => i.itemInstanceId === s.itemId)?.plugItemHashes?.includes(s.plugHash))) {
        reason = 'The slot does not show the selected plugs yet.'; continue;
      }
      if (!op.completed) {
        op.completed = true;
        await journal.persist();
      }
      return { ...base, ...observed, outcome: 'confirmed' as const, saved: true, savedSlot: slot,
        readback: { itemIds: op.savedItems, confirmedPlugs: reported.length, unreportedPlugs: sockets.length - reported.length } };
    } catch (error) {
      if (op.batchId && (error instanceof ProfileReadError || error instanceof PendingProfile || error instanceof BungieThrottle)) throw error;
      reason = error instanceof Error ? error.message : 'Verification unavailable.'; break; }
  }
  const acknowledged = op.writes.save === 'accepted';
  return { ...base, ...observed, outcome: acknowledged ? 'accepted' as const : 'pending' as const,
    stage: 'readback', acknowledged, reason, retryAfterSeconds: 15,
    next: 'Report the change as awaiting verification. Recheck with the operation ID using read-only verification. Do not send a second write.' };
}

export async function customize(client: BungieClient, member: Membership, journal: Journal, preview: boolean) {
  const op = journal.data;
  const { characterId, slot, appearance } = op.selection;
  if (!slot || !appearance || ![appearance.name, appearance.color, appearance.icon].some(Boolean)) throw new Error('Choose a name, color or icon.');
  if (op.writes.save) return verifyLoadout(client, member, journal);
  const read = () => client.profile<GearProfile>(member, [200, 206]);
  const profile = await read();
  const row = requireLoadout(profile, characterId, slot);
  if (!occupied(row)) throw new Error('This slot is empty or has not refreshed yet. No change sent.');
  const ids = chooseStyle(await client.loadoutPresets(), row, [], undefined, appearance);
  if (preview) return { status: 'preview', slot, before: describeStyle(row), after: describeStyle(ids), itemIds: row.items.map(i => i.itemInstanceId) };
  const fresh = await read();
  if (JSON.stringify(requireLoadout(fresh, characterId, slot)) !== JSON.stringify(row))
    throw new Error('Slot changed. Preview again.');
  op.customization = true;
  op.savedItems = row.items.map(i => i.itemInstanceId).filter(id => id && id !== '0');
  op.presets = ids;
  op.beforeMint = fresh.responseMintedTimestamp;
  op.submittedAt = Date.now();
  try {
    await dispatch(client, journal, 'save', '/Destiny2/Actions/Loadouts/UpdateLoadoutIdentifiers/', {
      characterId, membershipType: member.membershipType, loadoutIndex: slot - 1, ...ids });
  } catch (error) {
    if (!op.writes.save) return { outcome: 'failed', reason: error instanceof Error ? error.message : 'Change declined.' };
  }
  return verifyLoadout(client, member, journal, true);
}
