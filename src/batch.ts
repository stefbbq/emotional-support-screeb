import { BungieClient, BungieThrottle, type Membership } from './bungie.ts';
import { applyBuild } from './crafting.ts';
import { gearSlots, inventoryComponents, itemDefinition, listOwned, occupied, requireLoadout, type GearProfile, type ItemDetails } from './inventory.ts';
import { Journal, type Operation, type OperationStorage, type Selection } from './operations.ts';
import { armorMod } from './armor.ts';
import { describeStyle } from './loadouts.ts';

export type BatchInput = Omit<Selection, 'characterId'> & { label?: string };
export type Action = 'start' | 'pause' | 'resume' | 'cancel';
export interface BatchTools {
  preview(member: Membership, characterId: string, builds: BatchInput[]): Promise<unknown>;
  status(id?: string, waitSeconds?: number): Promise<ReturnType<typeof summary>>;
  control(id: string, action: Action, expectedRun?: string): Promise<ReturnType<typeof summary>>;
  task(id: string, cancel: boolean): Promise<ReturnType<typeof receipt> | undefined>;
  checkIdle(): Promise<void>;
}
export type Timings = Record<string, { calls: number; ms: number; errors: number }>;
export interface BatchEntry {
  id: string; label: string; slot: number; stage: string; status: string;
  socketCount: number; changed: number; attempts: number; waits: number;
  pendingSockets?: number;
  verifiedPlugs?: number; unreportedPlugs?: number;
  timing: Timings; started?: number; ended?: number; reason?: string;
}
export interface Batch {
  id: string; since: number; member: Membership; characterId: string;
  status: 'preview' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  entries: BatchEntry[]; index: number; created: number; expires: number;
  next: number; reason?: string; started?: number; finished?: number; previewTiming: Timings;
  run?: { id: string; created: number; updated: number };
}

export async function measure<T>(timing: Timings, stage: string, run: () => Promise<T>) {
  const start = Date.now();
  const metric = timing[stage] ??= { calls: 0, ms: 0, errors: 0 };
  metric.calls++;
  try { return await run(); }
  catch (error) { metric.errors++; throw error; }
  finally { metric.ms += Date.now() - start; }
}

// Time actual requests without recording credentials, paths, item IDs or payloads.
export class TimedClient extends BungieClient {
  constructor(readonly base: BungieClient, readonly timing: Timings) { super(); }
  override definition(type: string, hash: number) {
    return measure(this.timing, 'definition', () => this.base.definition(type, hash));
  }
  loadoutPresets() { return measure(this.timing, 'presets', () => this.base.loadoutPresets()); }
  async request<T>(path: string, body?: object, authenticated = true): Promise<T> {
    const stage = body ? path.split('/').at(-2)! : path.includes('/Item/') ? 'item' :
      path.includes('components=200,206') ? 'readback' : path.includes('/Profile/') ? 'profile' : 'account';
    return measure(this.timing, stage, () => this.base.request<T>(path, body, authenticated));
  }
}

// One immutable source profile plus a virtual inventory. Later previews see earlier
// transfers, equipment and plugs without sending any action to Bungie.
class PreviewClient extends TimedClient {
  readonly items = new Map<string, Promise<ItemDetails>>();
  constructor(base: BungieClient, timing: Timings, readonly snapshot: GearProfile) { super(base, timing); }
  override async profile<T>() { return this.snapshot as T; }
  override async item<T>(member: Membership, id: string) {
    if (!this.items.has(id)) this.items.set(id, super.item<ItemDetails>(member, id, [300, 305, 307, 310]));
    return await this.items.get(id) as T;
  }
  override async request<T>(path: string, body?: object, auth?: boolean): Promise<T> {
    if (body) throw new Error('Batch preview cannot send writes.');
    return super.request<T>(path, body, auth);
  }
  async advance(member: Membership, op: Operation) {
    const { characterId, itemIds, sockets, slot } = op.selection;
    const profile = this.snapshot;
    const inventory = profile.characterInventories!.data![characterId].items;
    const equipped = profile.characterEquipment!.data![characterId].items;
    for (const id of itemIds) {
      const item = listOwned(profile).get(id)!;
      if (item.location === 'equipped') continue;
      const from = item.characterId ? profile.characterInventories!.data![item.characterId].items : profile.profileInventory!.data!.items;
      const index = from.findIndex(i => i.itemInstanceId === id);
      if (index < 0) throw new Error('Unverified transfer source.');
      const [moved] = from.splice(index, 1);
      moved.bucketHash = (await this.definition(itemDefinition, moved.itemHash))?.inventory?.bucketTypeHash ?? moved.bucketHash;
      const old = equipped.findIndex(i => i.bucketHash === moved.bucketHash);
      if (old >= 0) inventory.push(...equipped.splice(old, 1));
      equipped.push(moved);
    }
    for (const s of sockets) {
      const item = await this.item<ItemDetails>(member, s.itemId);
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
}

export async function previewBatch(base: BungieClient, member: Membership, characterId: string, builds: BatchInput[],
  since: number, store: OperationStorage) {
  const now = Date.now();
  const batch: Batch = { id: crypto.randomUUID(), member, characterId, since, status: 'preview', entries: [], index: 0,
    created: now, expires: now + 15 * 60_000, next: 0, previewTiming: {} };
  const profile = await measure(batch.previewTiming, 'profile', () => base.profile<GearProfile>(member, [...inventoryComponents, 206, 305]));
  const client = new PreviewClient(base, batch.previewTiming, profile);
  const slots = profile.characterLoadouts?.data?.[characterId]?.loadouts;
  if (!slots) throw new Error('Loadout slots unavailable.');
  const recent = await store.recentPlans?.() ?? [];
  const taken = new Set(recent.filter(op => op.membershipId === member.membershipId && op.selection.characterId === characterId &&
    op.expiresAt > now && op.writes.save).map(op => op.selection.slot));
  const explicit = builds.flatMap(b => b.slot ? [b.slot] : []);
  if (new Set(explicit).size !== explicit.length) throw new Error('Choose a different slot for each build.');
  const prepared: Operation[] = [];
  const previews = [];
  const owned = listOwned(profile);
  const initial = (profile.characterEquipment?.data?.[characterId]?.items ?? [])
    .flatMap(i => i.itemInstanceId && gearSlots[i.bucketHash] ? [{ id: i.itemInstanceId, bucket: i.bucketHash }] : []);
  // Restore original plugs when another build omitted the socket because the
  // desired plug was already active at planning time.
  const originals = new Map<string, Map<number, number>>();
  for (const [i, input] of builds.entries()) {
    const slot = input.slot ?? slots.findIndex((r, n) => !occupied(r) && !taken.has(n + 1) && !explicit.includes(n + 1)) + 1;
    if (!slot) throw new Error('Not enough empty slots for this collection. No changes made.');
    const row = requireLoadout(profile, characterId, slot);
    if ((!occupied(row) && taken.has(slot)) || (occupied(row) && !input.overwrite))
      throw new Error('Slot ' + slot + ' is reserved or occupied. Explicit approval is required to overwrite.');
    if (input.overwrite && !input.slot) throw new Error('Specify the exact slot for an overwrite.');
    taken.add(slot);
    const ids = new Set(input.itemIds);
    if (ids.size !== input.itemIds.length) throw new Error('Duplicate item in build ' + (i + 1));
    // Preserve original gear in omitted slots even if an earlier build changed them.
    const buckets = await Promise.all(input.itemIds.map(async id => {
      const item = owned.get(id);
      if (!item) throw new Error('Missing item in build ' + (i + 1));
      return (await client.definition(itemDefinition, item.itemHash))?.inventory?.bucketTypeHash ?? item.bucketHash;
    }));
    for (const original of initial) if (!buckets.includes(original.bucket)) ids.add(original.id);
    const sockets = [...input.sockets];
    for (const id of ids) {
      for (const [socketIndex, plugHash] of originals.get(id) ?? []) {
        if (!sockets.some(s => s.itemId === id && s.socketIndex === socketIndex)) sockets.push({ itemId: id, socketIndex, plugHash });
      }
    }
    if (sockets.length > 60) throw new Error('Build exceeds 60 socket changes including restorations.');
    const op: Operation = { membershipId: member.membershipId, selection: { characterId, itemIds: [...ids], sockets,
      appearance: input.appearance, slot, overwrite: input.overwrite }, expiresAt: batch.expires, writes: {}, batchId: batch.id };
    const id = crypto.randomUUID();
    const journal = new Journal(id, op, { ...store, recentPlans: async () => recent, storePlan: async () => {} });
    const result = await applyBuild(client, member, { ...op.selection, preview: true }, journal, true);
    if (!('gear' in result) || !result.gear || !('sockets' in result) || !result.sockets)
      throw new Error('Build ' + (i + 1) + ' could not be previewed. ' + JSON.stringify(result).slice(0, 900));
    const changes = result.sockets.filter(s => !s.alreadyInstalled);
    for (const s of changes) {
      const map = originals.get(s.itemId) ?? new Map<number, number>();
      if (!map.has(s.socketIndex) && s.previousPlug) map.set(s.socketIndex, s.previousPlug);
      originals.set(s.itemId, map);
    }
    const label = input.label ?? describeStyle(op.presets!).name;
    batch.entries.push({ id, label, slot, stage: 'preview', status: 'waiting', changed: 0, socketCount: changes.length,
      attempts: 0, waits: 0, timing: {} });
    previews.push({ label, slot, overwrite: occupied(row), appearance: describeStyle(op.presets!), gear: result.gear,
      changes: changes.map(({ itemId, socketIndex, plugHash, mod }) => ({ itemId, socketIndex, plugHash, mod })) });
    prepared.push(op);
    await client.advance(member, op);
  }
  for (const [i, op] of prepared.entries()) await store.storePlan(batch.entries[i].id, op);
  return { batch, previews };
}

// Retain only the outcome for a task after another preview replaces the queue.
// A paused attempt and a later resume have distinct immutable task IDs.
export function receipt(b: Batch) {
  const saved = b.entries.filter(e => e.status === 'confirmed');
  const confirmedSlots = saved.map(e => e.slot);
  const outstandingSlots = b.entries.filter(e => e.status !== 'confirmed').map(e => e.slot);
  const confirmation = saved.length ? 'Confirmed saved slots: ' + confirmedSlots.join(', ') + '.' : 'No saves confirmed.';
  const message = b.status === 'completed' ? confirmation : b.status === 'running'
    ? 'Working on slot ' + b.entries[b.index]?.slot + '. ' + confirmation
    : 'Queue ' + b.status + '. ' + confirmation + (b.reason ? ' ' + b.reason : '');
  return { batchId:b.id, characterId:b.characterId, status:b.status, confirmedSlots, outstandingSlots, message,
    run:b.run, expiresAt:(b.started ?? b.created) + 3600000,
    verification:saved.map(e=>({slot:e.slot, verifiedPlugs:e.verifiedPlugs, unreportedPlugs:e.unreportedPlugs})) };
}

export function summary(b: Batch) {
  return { batchId: b.id, characterId: b.characterId, status: b.status, confirmed: b.index, total: b.entries.length,
    outcome: b.started ? receipt(b) : undefined,
    ...(b.status==='running' && {monitoring:{batchId:b.id,waitSeconds:18},
      nextStep:'Still running. Wait for the final queue status with the same batch ID and report the confirmed slots. No additional writes are needed.'}),
    reason: b.reason, expiresAt: b.expires, nextCheck: b.status === 'running' ? b.next : undefined,
    elapsedMs: b.started ? (b.finished ?? Date.now()) - b.started : undefined, previewTiming: b.previewTiming,
    builds: b.entries.map(({ id, ...entry }) => ({ ...entry, operationId: id })) };
}

export function stopBatch(batch: Batch, status: 'blocked' | 'paused' | 'cancelled' | 'completed', reason?: string) {
  batch.status = status;
  batch.reason = reason;
  batch.finished = Date.now();
  batch.expires = Math.min(batch.expires, Date.now() + 15 * 60_000);
}

export async function stepBatch(b: Batch, base: BungieClient, store: OperationStorage) {
  const entry = b.entries[b.index];
  const op = await store.getPlan(entry.id);
  if (!op || op.batchId !== b.id || op.membershipId !== b.member.membershipId || op.selection.characterId !== b.characterId ||
      op.selection.slot !== entry.slot || op.expiresAt <= Date.now()) return stopBatch(b, 'blocked', 'Plan expired or changed. Preview a new collection.');
  const client = new TimedClient(base, entry.timing);
  entry.started ??= Date.now();
  entry.attempts++;
  entry.status = 'running';
  const journal = new Journal(entry.id, op, store);
  const wait = (reason: string, ms: number, maxWaits = 8) => {
    entry.reason = reason;
    if (++entry.waits > maxWaits) {
      entry.status = 'blocked';
      stopBatch(b, 'blocked', reason);
    } else {
      const delay = entry.timing.backoff ??= { calls: 0, ms: 0, errors: 0 };
      delay.calls++;
      delay.ms += ms;
      entry.status = 'waiting';
      b.next = Date.now() + ms;
    }
  };
  try {
    const result = await measure(entry.timing, 'execution', () =>
      applyBuild(client, b.member, { ...op.selection, preview: false }, journal, true));
    entry.stage = 'stage' in result ? result.stage ?? 'gear' : 'gear';
    const previousChanges = entry.changed;
    entry.changed = Object.keys(op.writes).filter(k => k.startsWith('socket:') && op.writes[k] === 'accepted').length;
    const previousPending = entry.pendingSockets;
    entry.pendingSockets = 'pendingSockets' in result ? result.pendingSockets : undefined;
    const reason = ('reason' in result && result.reason) || ('error' in result && result.error) ||
      ('failed' in result && result.failed?.error) || ('problems' in result && result.problems?.[0]?.reason) || 'Check current gear before resuming.';
    if (result.status === 'saved') {
      if ('readback' in result && result.readback) {
        entry.verifiedPlugs = result.readback.confirmedPlugs;
        entry.unreportedPlugs = result.readback.unreportedPlugs;
      }
      entry.status = 'confirmed';
      entry.reason = undefined;
      entry.ended = Date.now();
      b.index++;
      if (b.index === b.entries.length) stopBatch(b, 'completed');
      else b.next = Date.now() + 650;
    } else if ('waitingForReadback' in result && result.waitingForReadback) {
      // Only stale reads get the short polling interval. Bound the number
      // of unchanged reads even if the API never reflects a successful insert.
      if (entry.changed > previousChanges || (previousPending && result.pendingSockets < previousPending)) entry.waits = 0;
      wait(reason, result.retryAfterMs, 60);
    } else if (result.status === 'continue') {
      entry.reason = undefined;
      entry.waits = 0;
      b.next = Date.now() + 650;
    } else if (op.writes.save || op.retryAfterMs || /^Waiting for/.test(reason)) {
      const ms = Math.max(op.retryAfterMs ?? 0, Math.min(15000, 1500 * 2 ** entry.waits));
      delete op.retryAfterMs;
      await journal.persist();
      wait(reason, ms);
    } else {
      entry.status = 'blocked';
      entry.reason = reason;
      stopBatch(b, 'blocked', reason);
    }
  } catch (error) {
    if (error instanceof BungieThrottle) return wait(error.message, error.retryAfterMs);
    entry.status = 'blocked';
    entry.reason = error instanceof Error ? error.message : 'Build interrupted. Check current gear.';
    stopBatch(b, 'blocked', entry.reason);
  }
}
