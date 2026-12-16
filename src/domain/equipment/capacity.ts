import type { Item } from '../inventory/inventory.ts';

export function destinationSpace(carried: readonly Item[], bucket: number, capacity: number | undefined, fromVault: boolean) {
  const used = carried.filter(i => i.bucketHash === bucket).length;
  const full = !!capacity && used >= capacity;
  // Free withdrawals first. A transfer from another character needs a vault hop.
  const order = (fromVault ? 0 : 2) + Number(full);
  return { bucket, used, capacity, full, order };
}

export function vaultSpace(occupied: number, deposit: boolean, fromVault: boolean) {
  return { peak: occupied + Number(deposit) + Number(!fromVault),
    after: occupied + Number(deposit) - Number(fromVault) };
}
