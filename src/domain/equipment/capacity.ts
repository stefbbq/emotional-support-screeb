import type { Item } from '../inventory/inventory.ts'

// The standard Destiny weapon and armor buckets have ten total slots.
export const GEAR_BUCKET_SIZE = 10
const VAULT_HOP = 2

export const destinationSpace = (
  carried: readonly Item[],
  bucket: number,
  total: number | undefined,
  fromVault: boolean,
  equipped: readonly Item[],
) => {
  // The bucket limit includes the worn item. A pull must fit before
  // the displaced item can be exchanged with it.
  const worn = equipped.filter((i) => i.bucketHash === bucket)

  const used = carried.filter(
    (i) => i.bucketHash === bucket && !worn.some((e) => e.itemInstanceId && e.itemInstanceId === i.itemInstanceId),
  ).length

  const capacity = total === undefined ? undefined : Math.max(0, total - worn.length)
  const full = capacity !== undefined && used >= capacity
  // Free withdrawals first. A transfer from another character needs a vault hop.
  const order = (fromVault ? 0 : VAULT_HOP) + Number(full)

  return { bucket, used, capacity, full, order }
}

export const vaultSpace = (occupied: number, deposit: boolean, fromVault: boolean) => {
  return { peak: occupied + Number(deposit) + Number(!fromVault), after: occupied + Number(deposit) - Number(fromVault) }
}
