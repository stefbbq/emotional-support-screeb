import { describeOwned } from './crafting.ts';
import type { BungieClient, Membership } from './bungie.ts';
import type { OperationStorage } from './operations.ts';
import type { BatchTools } from './batch.ts';
import { inventoryComponents, listOwned, type GearProfile } from './inventory.ts';

const retentionMs = 7 * 24 * 60 * 60_000;

export interface LootState {
  expiresAt: number;
  checkedAt: number;
  seen: string[];
  firstSeen: Record<string, number>;
}

export interface PlayerServices extends OperationStorage {
  batch: BatchTools;
  serialize<T>(run: () => Promise<T>): Promise<T>;
  getLoot(key: string): Promise<LootState | undefined>;
  storeLoot(key: string, value: LootState): Promise<void>;
}

export async function recentLoot(client: BungieClient, state: PlayerServices, membership: Membership,
  args: { offset: number; limit: number; refresh: boolean }) {
  const key = `loot:${membership.membershipType}:${membership.membershipId}`;
  const scanned = await state.serialize(async () => {
    const profile = await client.profile<GearProfile>(membership, [...inventoryComponents, 300, 304]);
    const owned = listOwned(profile);
    const now = Date.now();
    const old = await state.getLoot(key);
    const previous = old && old.expiresAt > now ? old : undefined;
    const seen = new Set(previous?.seen ?? []);
    const firstSeen = Object.fromEntries(Object.entries(previous?.firstSeen ?? {})
      .filter(([id, seenAt]) => owned.has(id) && seenAt > now - retentionMs));
    let newCount = 0;
    if (args.refresh && previous) {
      for (const id of owned.keys()) {
        if (!seen.has(id)) { firstSeen[id] = now; newCount++; }
      }
    }
    const baselineCreated = args.refresh && !previous;
    if (args.refresh) {
      await state.storeLoot(key, {
        expiresAt: now + retentionMs, checkedAt: now,
        seen: [...[...seen].filter((id) => !owned.has(id)), ...owned.keys()].slice(-12_000), firstSeen,
      });
    }
    return { profile, owned, firstSeen, newCount, baselineCreated, checkedAt: args.refresh ? now : previous?.checkedAt,
      previousCheck: previous?.checkedAt };
  });
  const items = [...scanned.owned.values()]
    .filter((item) => item.location === 'postmaster' || scanned.firstSeen[item.itemInstanceId])
    .sort((a, b) => (scanned.firstSeen[b.itemInstanceId] ?? 0) - (scanned.firstSeen[a.itemInstanceId] ?? 0));
  const page = items.slice(args.offset, args.offset + args.limit);
  return {
    baselineCreated: scanned.baselineCreated, checkedAt: scanned.checkedAt, previousCheck: scanned.previousCheck,
    newCount: scanned.newCount,
    items: await Promise.all(page.map(async (item) => ({
      ...await describeOwned(client, scanned.profile, item),
      firstSeenAt: scanned.firstSeen[item.itemInstanceId] ? new Date(scanned.firstSeen[item.itemInstanceId]).toISOString() : null,
      sameDefinitionCopies: [...scanned.owned.values()].filter((other) => other.itemHash === item.itemHash && other.itemInstanceId !== item.itemInstanceId).length,
    }))),
    nextOffset: args.offset + args.limit < items.length ? args.offset + args.limit : null,
    source: 'Postmaster and first observed since prior Screeb inventory checks. Bungie does not report when these items dropped.',
  };
}
