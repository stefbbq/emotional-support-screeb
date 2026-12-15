import catalog from './catalog.json' with { type: 'json' };
import type { BungieClient, Definition } from './bungie.ts';
import { gearSummary, itemDefinition, listOwned, requireCharacter, type GearProfile } from './inventory.ts';

const excluded = new Set(catalog.other);
const gear: Record<number, (string | number | null)[]> = catalog.gear;
const plugs: Record<number, (string | null)[]> = catalog.plugs;
export function catalogName(hash: number) { return gear[hash]?.[0]?.toString(); }
export function catalogPlug(hash: number) {
  const row = plugs[hash];
  if (row) return { hash, name: row[0]!, type: row[1] ?? '', effect: row[2] ?? '', category: row[3] ?? '' };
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
  const candidates = [...owned.values()].filter(i => (!wanted.size || wanted.has(i.itemHash))
    && (!q.location || q.location === i.location));
  const lookup: number[] = [];
  for (const hash of new Set(candidates.map(i => i.itemHash))) {
    const row = version && definition(hash);
    if (row) defs.set(hash, row);
    else if (!version || !excluded.has(hash)) lookup.push(hash);
  }
  // A new release may contain definitions that are not in the bundled snapshot yet.
  const limit = version ? 16 : lookup.length;
  await Promise.all(lookup.slice(0, limit).map(async hash => {
    const def = await client.definition(itemDefinition, hash);
    if (def) defs.set(hash, def);
    else unresolved.add(hash);
  }));
  for (const hash of lookup.slice(limit)) unresolved.add(hash);
  const rows = candidates.flatMap(i => {
    const def = defs.get(i.itemHash);
    const kind = kinds[def?.itemType ?? 0];
    if (!def || !kind || (q.kind && kind !== q.kind)) return [];
    if (target && def.classType !== undefined && def.classType < 3 && target.classType !== def.classType) return [];
    const summary = gearSummary(i, def, instances?.[i.itemInstanceId]);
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
    const other = !!q.characterId && i.characterId !== q.characterId;
    const action = i.location === 'postmaster' ? 'retrieve' : other && i.location === 'equipped' ? 'replace_on_source'
      : other && ((i.transferStatus ?? 0) & 2) ? 'blocked' : i.location === 'vault' || other ? 'transfer' : i.location;
    return [{ ...summary, kind, location: i.location, characterId: i.characterId, action,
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
