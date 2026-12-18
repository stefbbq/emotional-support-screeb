import { isSpare } from '../../domain/equipment/limits.ts';
import { armorStats } from '../../domain/inventory/stats.ts';
import catalog from '../../domain/inventory/catalog.json' with { type: 'json' };
import { ownedPlugs, savedSlots, wishlistMatch } from '../../domain/loot/rolls.ts';
import type { BungieClient, Definition } from '../../domain/game.ts';
import { artifactBucket, gearSummary, itemDefinition, listOwned, requireCharacter, type GearProfile } from '../../domain/inventory/inventory.ts';

const excluded = new Set(catalog.other);
const gear: Record<number, (string | number | null)[]> = catalog.gear;
const plugs: Record<number, (string | null)[]> = catalog.plugs;
export const catalogVersion = catalog.version;
export function catalogName(hash: number) { return gear[hash]?.[0]?.toString(); }
export function catalogPlug(hash: number) {
  const row = plugs[hash];
  if (row) return { hash, name: row[0]!, type: row[1] ?? '', effect: row[2] ?? '', category: row[3] ?? '' };
}
export { definition as catalogDefinition };
const layouts: Record<number,number> = catalog.sockets;
const artifacts: Record<number,string | null> = catalog.artifacts;
export function planningDefinition(hash:number): Definition | undefined {
  const name = artifacts[hash];
  const base = name ? {displayProperties:{name},inventory:{bucketTypeHash:artifactBucket}} : definition(hash);
  if(!base) return;
  const entries = catalog.layouts[layouts[hash]];
  if(!entries) return base;
  return {...base,sockets:{socketEntries:entries.map(([set,initial])=>({
    reusablePlugSetHash:set||undefined, singleInitialItemHash:initial||undefined
  }))}};
}
function definition(hash: number): Definition | undefined {
  const row = gear[hash];
  if (!row) return;
  const [name, type, label, bucket, tier, cls, ammo, damage, intrinsic, unique] = row;
  return { displayProperties: { name: String(name) }, itemType: Number(type), itemTypeDisplayName: String(label ?? ''),
    inventory: { bucketTypeHash: Number(bucket), tierTypeName: String(tier ?? '') },
    classType: Number(cls), defaultDamageType: Number(damage), intrinsicHash: Number(intrinsic),
    equippingBlock: { ammoType: Number(ammo), uniqueLabelHash: Number(unique) } };
}

export interface Query {
  perk?: string; locked?: boolean; inLoadout?: boolean; duplicatesOnly?: boolean; wishlistOnly?: boolean;
  minStats?: Record<string,number>;
  characterId?: string; kind?: string; name?: string; slot?: string; rarity?: string; element?: string;
  ammo?: string; type?: string; location?: string; minPower?: number; itemHashes?: number[];
}
const kinds: Record<number, string> = { 2: 'armor', 3: 'weapon', 16: 'subclass' };
const normalize = (s?: string) => s?.toLowerCase().replaceAll('’', "'").trim();
export async function inventory(client: BungieClient, profile: GearProfile, q: Query) {
  const target = q.characterId ? requireCharacter(profile, q.characterId) : undefined;
  const characters = Object.keys(profile.characters?.data ?? {});
  const missing = characters.flatMap(id => [
    ...(!profile.characterInventories?.data?.[id] ? ['inventory:' + id] : []),
    ...(!profile.characterEquipment?.data?.[id] ? ['equipped:' + id] : []),
  ]);
  if (!characters.length) missing.push('characters');
  if (!profile.profileInventory?.data) missing.push('vault');
  // Do not weaken listOwned's required-component checks on write paths.
  const owned = listOwned({ ...profile, profileInventory: { data: profile.profileInventory?.data ?? { items: [] } },
    characterEquipment: { data: profile.characterEquipment?.data ?? {} },
    characterInventories: { data: profile.characterInventories?.data ?? {} } });
  const version = await client.catalogVersion();
  const wanted = new Set(q.itemHashes);
  const defs = new Map<number, Definition>();
  const unresolved = new Set<number>();
  const uncertain = new Set<number>();
  const instances = profile.itemComponents?.instances?.data;
  const saved = q.inLoadout == null ? undefined : savedSlots(profile);
  const copies = new Map<number,number>();
  if (q.duplicatesOnly) for (const item of owned.values()) copies.set(item.itemHash,(copies.get(item.itemHash) ?? 0)+1);
  const plugNames = new Map<number,string>();
  if (q.perk && !version) {
    const hashes = new Set([...owned.keys()].flatMap(id=>ownedPlugs(profile,id).plugs.map(p=>p.hash)));
    await Promise.all([...hashes].slice(0,64).map(async h=>{
      const name = (await client.definition(itemDefinition,h))?.displayProperties?.name;
      if (name) plugNames.set(h,name);
    }));
  }
  const candidates = [...owned.values()].filter(i => (!wanted.size || wanted.has(i.itemHash))
    && (!q.location || q.location === i.location));
  const artifacts = new Set(candidates.filter(i=>i.bucketHash===artifactBucket).map(i=>i.itemHash));
  const lookup: number[] = [];
  for (const hash of new Set(candidates.map(i => i.itemHash))) {
    const row = version && definition(hash);
    if (row) defs.set(hash, row);
    else if (!version || !excluded.has(hash) || artifacts.has(hash)) lookup.push(hash);
  }
  // A new release may contain definitions that are not in the bundled snapshot yet.
  const limit = version ? 16 : lookup.length;
  await Promise.all(lookup.slice(0, limit).map(async hash => {
    const def = await client.definition(itemDefinition, hash);
    if (def) defs.set(hash, def);
    else unresolved.add(hash);
  }));
  for (const hash of lookup.slice(limit)) unresolved.add(hash);
  const spares=new Map<string,string>();
  if (target) {
    const needed=new Set(candidates.filter(i=>i.location==='equipped' && i.characterId!==q.characterId)
      .map(i=>i.characterId+'/'+i.bucketHash));
    for (const i of owned.values()) {
      if (!needed.size || (i.location!=='inventory' && i.location!=='vault')) continue;
      const def=defs.get(i.itemHash) ?? (version ? definition(i.itemHash) : undefined);
      if (!def || (i.location==='vault' && (((i.transferStatus??0)&3) || def.nonTransferrable))) continue;
      for (const owner of i.characterId ? [i.characterId] : characters) {
        const key=owner+'/'+(def.inventory?.bucketTypeHash ?? i.bucketHash);
        if (needed.has(key) && isSpare(def,profile.characters!.data![owner]?.classType) &&
            (!spares.has(key) || i.location==='inventory')) spares.set(key,i.location);
      }
    }
  }
  const rows = candidates.flatMap(i => {
    const def = defs.get(i.itemHash);
    const kind = def?.inventory?.bucketTypeHash===artifactBucket ? 'artifact' : kinds[def?.itemType ?? 0];
    if (!def || !kind || (q.kind && kind !== q.kind)) return [];
    if (target && def.classType !== undefined && def.classType < 3 && target.classType !== def.classType) return [];
    const summary = gearSummary(i, def, instances?.[i.itemInstanceId]);
    if (q.duplicatesOnly && (copies.get(i.itemHash) ?? 0)<2) return [];
    if (q.locked != null && i.state == null) { uncertain.add(i.itemHash); return []; }
    if (q.locked != null && q.locked !== summary.locked) return [];
    if (saved && !saved.complete && !saved.uses.has(i.itemInstanceId)) { uncertain.add(i.itemHash); return []; }
    if (saved && saved.uses.has(i.itemInstanceId)!==q.inLoadout) return [];
    if (q.minStats) {
      if (kind!=='armor') return [];
      const named = armorStats(profile,i.itemInstanceId,!version);
      for (const [name,min] of Object.entries(q.minStats)) {
        if (named[name] == null) { uncertain.add(i.itemHash); return []; }
        if (named[name]<min) return [];
      }
      summary.stats = named;
    }
    const checks = [[q.slot, summary.slot], [q.element, summary.damage], [q.ammo, summary.ammo],
      [q.rarity, summary.rarity], [q.type, summary.type], [q.name, summary.name]];
    if ((q.element || q.ammo) && kind !== 'weapon') return [];
    if (checks.some(([filter, value], index) => filter && value && (index < 4
      ? normalize(value) !== normalize(filter) : !normalize(value)?.includes(normalize(filter)!)))) return [];
    if (q.minPower && summary.power !== undefined && summary.power < q.minPower) return [];
    if (checks.some(([filter, value]) => filter && !value) || (q.minPower && summary.power === undefined)) {
      uncertain.add(i.itemHash);
      return [];
    }
    let matchedPerks: string[] | undefined;
    if (q.perk || q.wishlistOnly) {
      if (kind!=='weapon') return [];
      const roll = ownedPlugs(profile,i.itemInstanceId);
      const names = roll.plugs.map(p=>plugNames.get(p.hash) ?? catalogPlug(p.hash)?.name);
      if (q.perk) matchedPerks = names.filter((name): name is string=>!!name && normalize(name)!.includes(normalize(q.perk)!));
      if ((q.perk && !matchedPerks?.length) || (q.wishlistOnly && !wishlistMatch(i.itemHash,roll.plugs))) {
        if (!roll.hasSockets || !roll.hasAlternates || (q.perk && names.includes(undefined))) uncertain.add(i.itemHash);
        return [];
      }
    }
    const other = !!q.characterId && i.characterId !== q.characterId;
    const action = i.location === 'postmaster' ? 'retrieve' : other && i.location === 'equipped' ? 'replace_on_source'
      : other && ((i.transferStatus ?? 0) & 2) ? 'blocked' : i.location === 'vault' || other ? 'transfer' : i.location;
    const automaticReplacement=action==='replace_on_source' && !((i.transferStatus??0)&2) && !def.nonTransferrable
      ? spares.get(i.characterId+'/'+i.bucketHash) : undefined;
    return [{ ...summary, kind, automaticReplacement, location: i.location, characterId: i.characterId, action, matchedPerks,
      intrinsicHash: def.intrinsicHash || undefined, equipLimit: def.equippingBlock?.uniqueLabelHash || def.equippingBlock?.uniqueLabel }];
  }).sort((a, b) => a.itemHash - b.itemHash || a.itemId!.localeCompare(b.itemId!));
  const stale = !!version && version !== catalog.version;
  const complete = !missing.length && !unresolved.size && !uncertain.size && !stale;
  const coverage = { complete, countMeaning: complete ? 'exact' : 'at_least', characters,
    vaultChecked: !!profile.profileInventory?.data, missingLocations: missing,
    unresolvedHashes: [...unresolved], unknownFilterHashes: [...uncertain], catalogStale: stale,
    catalogVersion: version && catalog.version, liveVersion: version };
  return { rows, coverage, owned };
}
export type Candidate = Awaited<ReturnType<typeof inventory>>['rows'][number];

export async function searchInventory(client: BungieClient, profile: GearProfile,
  args: Query & { limit: number; cursor?: string }, membershipId: string) {
  const { limit, cursor, ...query } = args;
  const { rows, coverage } = await inventory(client, profile, query);
  let offset = 0;
  let fingerprint = '';
  if (cursor || rows.length > limit) {
    const bytes = new TextEncoder().encode(JSON.stringify([membershipId, query, coverage, rows]));
    fingerprint = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('base64url');
    if (cursor) {
      const parts = cursor.split('.');
      offset = Number(parts[1]);
      if (parts.length !== 2 || parts[0] !== fingerprint || !Number.isSafeInteger(offset) || offset < 0 || offset >= rows.length)
        throw new Error('Inventory, coverage or filters changed. Restart the search without a cursor.');
    }
  }
  const count = (items: Candidate[]) => ({ definitions: new Set(items.map(r => r.itemHash)).size, copies: items.length });
  return { ...coverage, ...count(rows), postmaster: count(rows.filter(r => r.location === 'postmaster')),
    items: rows.slice(offset, offset + limit), moreMatches: offset + limit < rows.length,
    nextCursor: offset + limit < rows.length ? fingerprint + '.' + (offset + limit) : null };
}
