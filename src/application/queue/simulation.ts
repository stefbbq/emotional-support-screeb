import { composeClient, BungieThrottle, type Definition, type BungieClient, type Membership } from '../../domain/game.ts';
import { itemDefinition, listOwned, type GearProfile, type ItemDetails } from '../../domain/inventory/inventory.ts';
import type { Operation } from '../execution/operations.ts';
import { armorMod } from '../planning/armor.ts';
import { vaultBucket } from '../planning/vault.ts';
import type { Timings } from './batch.ts';

export async function measure<T>(timing: Timings, stage: string, run: () => Promise<T>) {
  const start = Date.now();
  const metric = timing[stage] ??= { calls: 0, ms: 0, errors: 0 };
  metric.calls++;
  try { return await run(); }
  catch (error) { metric.errors++; throw error; }
  finally { metric.ms += Date.now() - start; }
}

// Time actual requests without recording credentials, paths, item IDs or payloads.
export function timedClient(base: BungieClient, timing: Timings) {
  return composeClient(base,{
    definition: (type,hash) => measure(timing,'definition',() => base.definition(type,hash)),
    loadoutPresets: () => measure(timing,'presets',() => base.loadoutPresets()),
    profile<T>(m: Membership, c: number[], intent?: 'approval') {
      return measure(timing,c.join(',')==='200,206'?'readback':'profile',() => base.profile<T>(m,c,intent));
    },
    item<T>(m: Membership, id: string, c: number[]) {
      return measure(timing,'item',() => base.item<T>(m,id,c));
    },
    request<T>(path: string, body?: object, auth?: boolean) {
      return measure(timing,body ? path.split('/').at(-2)! : 'account',() => base.request<T>(path,body,auth));
    },
  });
}

export async function requiredDefinitions(client: BungieClient, hashes: number[]) {
  const pending = [...new Set(hashes)];
  const definitions = new Map<number, Definition>();
  async function worker() {
    while (pending.length) {
      const hash = pending.pop()!;
      for (let attempt=0; attempt<3; attempt++) {
        let delay = 100 * (attempt+1);
        try {
          const def = await client.definition(itemDefinition,hash);
          if (def) { definitions.set(hash,def); break; }
        } catch (error) {
          if (error instanceof BungieThrottle) {
            if (error.retryAfterMs > 2000 || attempt === 2) throw error;
            delay = error.retryAfterMs;
          }
        }
        if (attempt === 2) throw new Error('Definition ' + hash + ' unavailable after three attempts. Retry the preview.');
        await new Promise(resolve => setTimeout(resolve,delay));
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(4,pending.length)},worker));
  return definitions;
}

// Only this preview owns the mutable simulation. Never expose the source snapshot.
export function simulation(base: BungieClient, snapshot: GearProfile, definitions: Map<number,Definition>) {
  const items = new Map<string, Promise<ItemDetails>>();
  const client = composeClient(base,{
    definition: async (type,hash) => (type === itemDefinition ? definitions.get(hash) : undefined) ?? base.definition(type,hash),
    async profile<T>() { return snapshot as T; },
    async item<T>(member: Membership, id: string) {
      if (!items.has(id)) items.set(id,base.item<ItemDetails>(member,id,[300,305,307,310]).then(v=>structuredClone(v)));
      return await items.get(id) as T;
    },
    async request<T>(path: string, body?: object, auth?: boolean) {
      if (body) throw new Error('Preview cannot write to Bungie.');
      return base.request<T>(path,body,auth);
    },
  });
  async function advance(member: Membership, op: Operation) {
    const { characterId, itemIds, sockets, slot } = op.selection;
    const profile = snapshot;
    const inventory = profile.characterInventories!.data![characterId].items;
    const equipped = profile.characterEquipment!.data![characterId].items;
    for (const move of op.vaultMoves ?? []) {
      const index = inventory.findIndex(i => i.itemInstanceId === move.itemId);
      if (index < 0) throw new Error('Cannot simulate vaulting ' + move.name + '.');
      const [outgoing] = inventory.splice(index, 1);
      profile.profileInventory!.data!.items.push({ ...outgoing, bucketHash: vaultBucket });
    }
    for (const id of itemIds) {
      const item = listOwned(profile).get(id)!;
      if (item.location === 'equipped') continue;
      const from = item.characterId ? profile.characterInventories!.data![item.characterId].items : profile.profileInventory!.data!.items;
      const index = from.findIndex(i => i.itemInstanceId === id);
      if (index < 0) throw new Error('Unverified transfer source.');
      const [moved] = from.splice(index, 1);
      moved.bucketHash = (await client.definition(itemDefinition, moved.itemHash))?.inventory?.bucketTypeHash ?? moved.bucketHash;
      const old = equipped.findIndex(i => i.bucketHash === moved.bucketHash);
      if (old >= 0) {
        const [displaced] = equipped.splice(old, 1);
        inventory.push({ ...displaced, transferStatus: (displaced.transferStatus ?? 0) & ~1 });
      }
      equipped.push(moved);
    }
    for (const s of sockets) {
      const item = await client.item<ItemDetails>(member, s.itemId,[300,305,307,310]);
      const socket = item.sockets!.data!.sockets[s.socketIndex];
      const energy = item.instance?.data?.energy;
      const a = armorMod(socket.plugHash), b = armorMod(s.plugHash);
      if (a && b && energy) {
        energy.energyUsed += b.cost - a.cost;
        energy.energyUnused = energy.energyCapacity - energy.energyUsed;
      }
      socket.plugHash = s.plugHash;
    }
    profile.characterLoadouts!.data![characterId].loadouts[slot! - 1] = {
      ...op.presets!, items: itemIds.map(itemInstanceId => ({ itemInstanceId })),
    };
  }
  return { ...client, snapshot, advance };
}
