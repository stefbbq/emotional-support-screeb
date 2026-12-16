import type { BungieClient, LoadoutPresets, Membership } from './bungie.ts';
import { itemDefinition, occupied, requireLoadout, type GearProfile, type Loadout } from './inventory.ts';
import { dispatch, type Journal, type Operation } from './operations.ts';
import { catalogName } from './search.ts';

export interface Appearance { preserve?: boolean; name?: string; color?: string; icon?: string }
export interface PresetIds { nameHash: number; colorHash: number; iconHash: number }

// Optional organization for the first 20 slots. A preset name does not prove
// which subclass was saved. This helper only labels positions the API returned.
export function elementPosition(slot:number) {
  if (!Number.isInteger(slot) || slot<1 || slot>20) return;
  const row=Math.floor((slot-1)/4), column=(slot-1)%4;
  return {row:row+1,column:column+1,element:['Solar','Arc','Void','Stasis','Strand'][row],
    role:['Primary','Secondary or Prismatic','Tertiary or Prismatic','PvP, fourth or Prismatic'][column]};
}

// Bungie only gives the swatches and icon images, so use readable aliases tied to
// stable hashes. Unknown options are still selectable by their decimal hash.
const names: Record<number, string> = {
  752612103: 'Alpha', 752612102: 'Beta', 752612101: 'Gamma', 752612100: 'Delta', 752612099: 'Epsilon',
  2755629633: 'PvE', 2755629638: 'PvP', 2755629639: 'Stasis', 2755629636: 'Solar', 2755629637: 'Arc',
  2755629642: 'Void', 2755629643: 'Strand', 2738852079: 'Prismatic', 2738852078: 'Support',
  752612098: 'Vanguard', 752612097: 'Crucible', 752612096: 'Gambit', 752612111: 'Raid',
  752612110: 'Dungeon', 2755629634: 'Trials', 2755629635: 'Nightfall', 2755629632: 'Strike',
};
const colors: Record<number, string> = {
  3871954967: 'Charcoal', 3871954966: 'Silver', 3871954965: 'Gray', 3871954964: 'Cyan',
  3871954963: 'Slate', 3871954962: 'Sky', 3871954961: 'Blue', 3871954960: 'Navy',
  3871954975: 'Gold', 3871954974: 'Bronze', 1693821586: 'Forest', 1693821587: 'Teal',
  1693821584: 'Green', 1693821585: 'Orange', 1693821590: 'Rose', 1693821591: 'Plum',
  1693821588: 'Purple', 1693821589: 'Indigo', 1693821594: 'Red', 1693821595: 'Maroon',
  1677044031: 'Pink', 1677044030: 'Berry',
};
const icons: Record<number, string> = {
  1143786718: 'Arc', 1143786719: 'Solar', 1143786712: 'Void', 1143786713: 'Stasis',
  1143786714: 'Strand', 814121290: 'Prismatic',
};
const palette: Record<string, string> = { Arc: 'Cyan', Solar: 'Orange', Void: 'Purple', Stasis: 'Blue',
  Strand: 'Green', Prismatic: 'Pink' };
export const elements: Record<string, string[]> = {
  Void: ['Voidwalker', 'Nightstalker', 'Sentinel'], Solar: ['Dawnblade', 'Gunslinger', 'Sunbreaker'],
  Arc: ['Stormcaller', 'Arcstrider', 'Striker'], Strand: ['Broodweaver', 'Threadrunner', 'Berserker'],
  Stasis: ['Shadebinder', 'Revenant', 'Behemoth'],
};
export function elementOf(name?: string) {
  return name?.startsWith('Prismatic') ? 'Prismatic' : Object.keys(elements).find(e => elements[e].includes(name ?? ''));
}
export function describeStyle(ids: PresetIds) {
  return { name: names[ids.nameHash] ?? String(ids.nameHash), color: colors[ids.colorHash] ?? String(ids.colorHash),
    icon: icons[ids.iconHash] ?? String(ids.iconHash) };
}
export function presetMenu(p: LoadoutPresets) {
  const options = (values: number[], labels: Record<number, string>) =>
    values.filter(v => v && v !== 2166136261).map(hash => ({ hash, label: labels[hash] ?? String(hash) }));
  return { names: options(p.loadoutNameHashes, names), colors: options(p.loadoutColorHashes, colors),
    icons: options(p.loadoutIconHashes, icons) };
}
export function chooseStyle(p: LoadoutPresets, row: Loadout, used: number[], theme?: string, choice?: Appearance, preserve = true) {
  const menu = presetMenu(p);
  function pick(list: typeof menu.names, value: number, requested?: string, preferred?: string, unique = false) {
    if (!list.length) throw new Error('No valid presets available. No change sent.');
    const match = (s?: string) => list.find(o => o.label.toLowerCase() === s?.toLowerCase() || String(o.hash) === s);
    if (requested) {
      const found = match(requested);
      if (!found) throw new Error('Unknown preset "' + requested + '". Choose from ' + list.map(o => o.label).join(', '));
      return found.hash;
    }
    if (preserve && occupied(row) && list.some(o => o.hash === value)) return value;
    const allowed = (hash: number) => !unique || !used.includes(hash);
    const wanted = match(preferred);
    if (wanted && allowed(wanted.hash)) return wanted.hash;
    return list.find(o => allowed(o.hash))?.hash ?? wanted?.hash ?? list[0].hash;
  }
  return { nameHash: pick(menu.names, row.nameHash, choice?.name, theme, true),
    colorHash: pick(menu.colors, row.colorHash, choice?.color, palette[theme ?? '']),
    iconHash: pick(menu.icons, row.iconHash, choice?.icon, theme) };
}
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
  const requested = data?.selection.expectedSubclass;
  if (requested && ![subclass, theme].some(s => s?.toLowerCase() === requested.toLowerCase()))
    throw new Error('Expected ' + requested + ' but found ' + (subclass ?? 'an unverified subclass') + '. No snapshot was sent.');
  const result = chooseStyle(p, row, used, theme, data?.selection.appearance, data?.selection.appearance?.preserve ?? !theme);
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
    } catch (error) { reason = error instanceof Error ? error.message : 'Verification unavailable.'; break; }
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
