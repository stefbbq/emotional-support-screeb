import { destinationSpace, vaultSpace } from '../../domain/equipment/capacity.ts';
import type { BungieClient, Definition } from '../../domain/game.ts';
import { gearSlots, itemDefinition, listOwned, type GearProfile, type OwnedItem } from '../../domain/inventory/inventory.ts';
import type { Operation } from '../execution/operations.ts';

export const vaultBucket = 138197802;
export interface VaultMove {
  itemId: string;
  itemHash: number;
  name: string;
  bucket: number;
  slot: string;
  forItemId: string;
  incoming: string;
  locked: boolean;
  savedSlots: number[];
  usedAgain: boolean;
  displaced: boolean;
}
export interface SpacePreferences {
  keep: Set<string>;
  future: Set<string>;
  displaced: Set<string>;
}
export type Incoming = { item: OwnedItem; definition: Definition; slot: string; moving: boolean };
export type Step = { item: OwnedItem; move?: VaultMove };
type SpacePlan = { steps: Step[]; proposed?: VaultMove[]; problem?: { itemId: string; reason: string; suggestion?: VaultMove }; waiting?: string };

export function vaultCount(profile: GearProfile) {
  return profile.profileInventory?.data?.items.filter(i => i.bucketHash === vaultBucket).length ?? 0;
}

async function candidate(client: BungieClient, profile: GearProfile, characterId: string, bucket: number,
  incoming: Incoming, exclude: Set<string>, preferences?: SpacePreferences): Promise<VaultMove | undefined> {
  const saved = profile.characterLoadouts?.data?.[characterId]?.loadouts ?? [];
  const choices = [...listOwned(profile).values()].flatMap(item => {
    const id = item.itemInstanceId;
    if (item.location !== 'inventory' || item.characterId !== characterId || item.bucketHash !== bucket ||
        exclude.has(id) || preferences?.keep.has(id) || preferences?.future.has(id) || ((item.transferStatus ?? 0) & 3)) return [];
    const savedSlots = saved.flatMap((s, n) => s.items.some(i => i.itemInstanceId === id) ? [n+1] : []);
    const locked = !!((item.state ?? 0) & 1);
    const usedAgain = preferences?.future.has(id) ?? false;
    const displaced = preferences?.displaced.has(id) ?? false;
    const score = Number(usedAgain)*8 + Number(locked)*4 + Number(!displaced)*2 + Number(!!savedSlots.length);
    return [{ item, savedSlots, locked, usedAgain, displaced, score }];
  }).sort((a,b) => a.score-b.score || a.item.itemInstanceId.localeCompare(b.item.itemInstanceId));
  for (const {item, savedSlots, locked, usedAgain, displaced} of choices) {
    const def = await (client.transferDefinition?.(item.itemHash) ?? client.definition(itemDefinition, item.itemHash));
    if (!def || def.nonTransferrable || ![2,3].includes(def.itemType ?? 0) ||
        def.inventory?.bucketTypeHash !== bucket) continue;
    return { itemId:item.itemInstanceId, itemHash:item.itemHash, name:def.displayProperties?.name ?? item.itemInstanceId,
      bucket, slot:incoming.slot, forItemId:incoming.item.itemInstanceId,
      incoming:incoming.definition.displayProperties?.name ?? incoming.item.itemInstanceId, locked, savedSlots, usedAgain, displaced };
  }
}

// Simulate peak vault occupancy in actual transfer order. A withdrawal with a
// free destination can create the space needed for the next swap. A transfer
// from another character temporarily uses an additional vault slot.
export async function planTransfers(client: BungieClient, profile: GearProfile, characterId: string,
  selected: Incoming[], op?: Operation, planning?: SpacePreferences): Promise<SpacePlan> {
  const moving = selected.filter(s => s.moving);
  const steps: Step[] = [];
  const proposed: VaultMove[] = [];
  if (!moving.length) return { steps };
  const carried = profile.characterInventories?.data?.[characterId]?.items;
  if (!carried) return { steps, problem:{ itemId:'', reason:'Character inventory is unavailable. Refresh the preview.' } };
  const selectedIds = new Set(selected.map(s => s.item.itemInstanceId));
  const rows = await Promise.all(moving.map(async incoming => {
    const bucket = incoming.definition.inventory?.bucketTypeHash ?? 0;
    const gear = gearSlots[bucket] && incoming.slot !== 'subclass';
    const reported = bucket ? (await client.definition('DestinyInventoryBucketDefinition', bucket))?.itemCount : undefined;
    // The standard Destiny weapon and armor buckets have ten total slots.
    const total = reported || (gear ? 10 : undefined);
    const equipped = profile.characterEquipment?.data?.[characterId]?.items ?? [];
    return {incoming,...destinationSpace(carried,bucket,total,incoming.item.location==='vault',equipped)};
  }));
  let occupied = vaultCount(profile);
  const maximum = rows.some(r => r.full || r.incoming.item.location === 'inventory')
    ? (await client.definition('DestinyInventoryBucketDefinition', vaultBucket))?.itemCount : undefined;
  const owned = listOwned(profile);
  for (const { incoming, bucket, full, used, capacity } of rows.sort((a,b) => a.order-b.order)) {
    const { item, slot } = incoming;
    const itemId = item.itemInstanceId;
    const fromVault = item.location === 'vault';
    const approved = op?.vaultMoves?.find(m => m.forItemId === itemId);
    const problem = (reason: string, suggestion?: VaultMove) => ({ steps, problem: { itemId, reason, suggestion } });
    if (op?.writes['transfer:' + itemId] || (!fromVault && op?.writes['vault:' + itemId]))
      return {steps, waiting:'Confirming transfer of ' + (incoming.definition.displayProperties?.name ?? itemId) + '.'};
    if (approved && op?.writes['vault:' + approved.itemId]) {
      const actual = owned.get(approved.itemId);
      if (!actual || (actual.location === 'inventory' && actual.characterId === characterId))
        return {steps, waiting:'Checking whether ' + approved.name + ' reached the vault. No repeat transfer.'};
      if (actual.location !== 'vault') return problem(approved.name + ' changed location. Preview again.');
    }
    let move: VaultMove | undefined;
    if (!capacity) return problem('Cannot confirm space for the selected item. Check inventory capacity.');
    if (full) {
      if (used !== capacity || !gearSlots[bucket] || slot === 'subclass')
        return problem('Check the ' + slot + ' inventory capacity and preview again.');
      if (approved && !planning) {
        const actual = owned.get(approved.itemId);
        if (!actual || actual.location !== 'inventory' || actual.characterId !== characterId ||
            op?.protectedIds?.includes(approved.itemId) || op?.futureIds?.includes(approved.itemId) ||
            actual.itemHash !== approved.itemHash || actual.bucketHash !== bucket || selectedIds.has(approved.itemId) ||
            !!((actual.state ?? 0) & 1) !== approved.locked || ((actual.transferStatus ?? 0) & 3) ||
            op?.writes['vault:' + approved.itemId])
          return problem(approved.name + ' is no longer available for the approved vault move. Preview again.');
        move = approved;
      } else {
        move = await candidate(client, profile, characterId, bucket, incoming, selectedIds, planning ?? {
          keep:new Set(op?.protectedIds), future:new Set(op?.futureIds), displaced:new Set()
        });
        if (!move) return problem('No eligible carried ' + slot + ' item can be vaulted. Free one space or revise protected items.');
        if (!planning && op?.batchId) proposed.push(move);
        else if (!planning) return problem('The ' + slot + ' inventory is full. Preview a collection to approve moving ' +
          move.name + ' to the vault.', move);
      }
    }
    const {peak,after} = vaultSpace(occupied,!!move,fromVault);
    if (move && !maximum) return problem('Could not verify vault capacity. Refresh before moving ' + move.name + '.', move);
    if (maximum && peak > maximum) return problem('Free ' + (peak-maximum) + ' more vault space(s) before the ' +
      slot + ' transfer. ' + (fromVault ? 'A swap needs temporary space.' : 'Cross-character transfers pass through the vault.'), move);
    occupied = after;
    steps.push({ item, move });
  }
  // Only offer a change once all incoming items, including intermediate
  // vault hops, fit. A partial suggestion cannot authorize a transfer.
  if (proposed.length) return {steps:[], proposed, problem:{itemId:proposed[0].forItemId,
    reason:'The '+proposed.map(m=>m.slot).join(' and ')+' inventory needs more room.'}};
  return { steps };
}
