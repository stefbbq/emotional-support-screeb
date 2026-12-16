import { BungieRejection, BungieThrottle, composeClient, PendingProfile, type BungieClient, type Membership } from '../../domain/game.ts';
import { gearSlots, listOwned, type GearProfile } from '../../domain/inventory/inventory.ts';

type ExpectedLocation = { character?: string; equipped?: boolean; until: number };
type Evidence = { expected?: Record<string,ExpectedLocation>; mint?: number; equipment?: string; lastWrite?: number; before?: number; expiresAt: number };
export interface EvidenceStore {
  update(key: string, reduce: (old?: Evidence) => Evidence): Promise<Evidence>;
}

// This instance belongs to one player object. Completed values only are shared
// across requests. Cloudflare cannot share pending I/O across request contexts.
export function playerReads(now = Date.now) {
  const values = new Map<string, { expires: number; value: unknown }>();
  let generation = 0;
  let writing = 0;
  const invalidate = () => { generation++; values.clear(); };
  const pending = new Map<string,Promise<void>>();
  function scope(identity: string) {
    return async function read<T>(key: string, fetch: () => Promise<T>, complete: (value: T) => boolean): Promise<T> {
      const epoch = generation;
      const id = JSON.stringify([identity, epoch, key]);
      const hit = values.get(id);
      if (hit && hit.expires > now()) return structuredClone(hit.value as T);
      if (writing) return fetch();
      // Only signal completion across request contexts. No response stream
      // or pending fetch is used by another Worker invocation.
      const wait = pending.get(id);
      if (wait) {
        await wait;
        return read(key,fetch,complete);
      }
      const expires = now() + 5000;
      const load = fetch().then(value => {
        if (epoch === generation && expires > now() && complete(value)) {
          values.delete(id);
          values.set(id, { value, expires });
          if (values.size > 8) values.delete(values.keys().next().value!);
        }
        return value;
      }).finally(() => pending.delete(id));
      pending.set(id,load.then(()=>{},()=>{}));
      return structuredClone(await load);
    };
  }
  return { scope, invalidate, begin: () => { writing++; invalidate(); }, end: () => { writing--; invalidate(); } };
}

function complete(profile: GearProfile, components: number[]) {
  const data: Record<number, unknown> = {
    102:profile.profileInventory?.data, 103:profile.profileCurrencies?.data, 200:profile.characters?.data,
    201:profile.characterInventories?.data, 205:profile.characterEquipment?.data, 206:profile.characterLoadouts?.data,
    300:profile.itemComponents?.instances?.data, 304:profile.itemComponents?.stats?.data,
    305:profile.itemComponents?.sockets?.data, 310:profile.itemComponents?.reusablePlugs?.data,
  };
  return components.every(c => data[c] != null);
}

function equipped(profile: GearProfile) {
  const data = profile.characterEquipment?.data;
  return data && JSON.stringify(Object.entries(data).flatMap(([id, row]) =>
    row.items.filter(i => gearSlots[i.bucketHash]).map(i => [id,i.bucketHash,i.itemInstanceId])).sort());
}

// Keep an intent across request boundaries even if a POST response is lost.
// The operation journal owns retry safety. These short-lived expectations
// guard fresh previews through a separate MCP connection or after eviction.
function predict(path: string, value: object, until: number): Record<string,ExpectedLocation> {
  const body = value as {itemId?:string; characterId?:string; itemIds?:string[]; transferToVault?:boolean};
  if (path.endsWith('/TransferItem/') && body.itemId)
    return {[body.itemId]:{character:body.transferToVault ? undefined : body.characterId,until}};
  if (path.endsWith('/EquipItems/') && body.itemIds)
    return Object.fromEntries(body.itemIds.map(id=>[id,{character:body.characterId,equipped:true,until}]));
  return {};
}

function reconcile(expected: Evidence['expected'], profile: GearProfile, now:number) {
  if (!expected) return;
  const owned = listOwned(profile);
  const pending = Object.entries(expected).filter(([id,want])=>{
    const item = owned.get(id);
    if (want.until <= now) return false;
    if (!item) return true;
    if (!want.character) return item.location!=='vault';
    return item.characterId!==want.character || (want.equipped && item.location!=='equipped');
  });
  return pending.length ? Object.fromEntries(pending) : undefined;
}

export function profileReaders(base: BungieClient, cache: ReturnType<typeof playerReads>, store: EvidenceStore,
  identity: string, now = Date.now) {
  const cached = cache.scope(identity);
  let member: Membership | undefined;
  const key = (m: Membership) => 'evidence:' + m.membershipType + ':' + m.membershipId;
  const update = (m: Membership, reduce: (old: Evidence) => Evidence) => store.update(key(m), old =>
    reduce(old && old.expiresAt > now() ? old : {expiresAt: now() + 3600000}));

  async function profile<T>(m: Membership, components: number[], intent?: 'approval'): Promise<T> {
    member = m;
    const [read, probe] = await Promise.all([
      base.profile<GearProfile>(m, components),
      intent==='approval' && components.includes(205) ? base.profile<GearProfile>(m,[200,205]) : undefined,
    ]);
    if (!components.some(c => [102,201,205,206].includes(c))) return read as T;
    const time = Date.parse(read.responseMintedTimestamp ?? '');
    const gear = components.includes(205) ? equipped(read) : undefined;
    // Approval snapshots must agree with the narrower equipment endpoint.
    if (gear && probe) {
      const probeTime = Date.parse(probe.responseMintedTimestamp ?? '');
      if ((!Number.isFinite(time) || !Number.isFinite(probeTime) || probeTime >= time) && equipped(probe) !== gear) {
        await update(m,prior=>probeTime>(prior.mint ?? 0) ? {...prior,mint:probeTime,equipment:equipped(probe)} : prior);
        throw new PendingProfile('Inventory still shows earlier equipment. Waiting for the locations to agree.',{
          observed:read.responseMintedTimestamp,latest:probe.responseMintedTimestamp,ageMs:Math.max(0,now()-time)
        });
      }
    }
    const old = await update(m, prior => {
      if (!Number.isFinite(time) && !prior.mint && prior.expected && gear &&
          components.includes(201) && components.includes(102))
        return {...prior,expected:reconcile(prior.expected,read,now())};
      if (!Number.isFinite(time) || time < (prior.mint ?? 0) || time < (prior.lastWrite ?? 0) ||
          time <= (prior.before ?? 0) || (time === prior.mint && prior.equipment && gear && gear !== prior.equipment))
        return prior;
      const expected = prior.expected && components.includes(201) && components.includes(102) && gear
        ? reconcile(prior.expected,read,now()) : prior.expected;
      if (prior.mint === time && (!gear || prior.equipment) && prior.expected===expected) return prior;
      return { ...prior, expected, mint: time, equipment: gear ?? (prior.mint === time ? prior.equipment : undefined),
        expiresAt: now()+3600000 };
    });
    const details = { observed:read.responseMintedTimestamp, latest:old.mint ? new Date(old.mint).toISOString() : undefined,
      lastWrite:old.lastWrite, ageMs:Number.isFinite(time) ? Math.max(0,now()-time) : undefined };
    if (intent==='approval' && old.expected && Object.values(old.expected).some(e=>e.until>now()))
      throw new PendingProfile('Waiting for recent transfers or equipment to appear before planning moves.',details);
    if ((old.mint && (!Number.isFinite(time) || time < old.mint)) || time < (old.lastWrite ?? 0) ||
        time <= (old.before ?? 0) || (gear && old.equipment && old.equipment !== gear))
      throw new PendingProfile('Waiting for a consistent Bungie profile newer than the last change.',details);
    return read as T;
  }

  const fresh = composeClient(base, {
    profile,
    async membership(id) { return member = await base.membership(id); },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (!body) return base.request<T>(path,body,auth);
      cache.begin();
      const target = member;
      const at = now();
      const changes = predict(path,body,at+90000);
      const forget = async (ids:string[]) => {
        if (!target || !ids.length) return;
        await update(target,prior=>{
          const expected = {...prior.expected};
          for (const id of ids) delete expected[id];
          return {...prior,expected:Object.keys(expected).length ? expected : undefined};
        });
      };
      try {
        if (target) await update(target,prior=>({...prior,before:prior.mint,lastWrite:at,expiresAt:at+3600000,
          expected:Object.keys(changes).length ? {...prior.expected,...changes} : prior.expected}));
        const result = await base.request<T>(path,body,auth);
        const rows = (result as {equipResults?:{itemInstanceId:string;equipStatus:number}[]})?.equipResults;
        if (Array.isArray(rows)) await forget(rows.filter(r=>r?.equipStatus>1).map(r=>r.itemInstanceId));
        return result;
      } catch (error) {
        if (error instanceof BungieRejection || error instanceof BungieThrottle) await forget(Object.keys(changes));
        throw error;
      } finally { cache.end(); }
    },
  });
  const browse = composeClient(fresh, {
    profile<T>(m: Membership, components: number[]) {
      const canonical = [...new Set(components)].sort((a,b)=>a-b);
      return cached(key(m)+'/'+canonical.join(','), () => profile<T>(m,components), value => complete(value as GearProfile,components));
    },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (body) throw new Error('Read-only inventory request.');
      return base.request<T>(path,body,auth);
    },
  });
  return { fresh, browse };
}
