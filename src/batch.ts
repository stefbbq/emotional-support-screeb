import { BungieClient, BungieThrottle, type Membership } from './bungie.ts';
import { applyBuild } from './crafting.ts';
import { gearSlots, inventoryComponents, itemDefinition, listOwned, occupied, requireLoadout, type GearProfile, type ItemDetails } from './inventory.ts';
import { Journal, type Operation, type OperationStorage, type Selection } from './operations.ts';
import { armorMod } from './armor.ts';
import { vaultBucket, type VaultMove } from './vault.ts';
import { describeStyle } from './loadouts.ts';

export class PreviewBlocked extends Error {
  constructor(readonly details: object) { super('Resolve the listed preview issues before starting a collection.'); }
}
export type BatchInput = Omit<Selection, 'characterId'> & { label?: string };
export type Action = 'start' | 'pause' | 'resume' | 'cancel';
export interface BatchTools {
  preview(member: Membership, characterId: string, builds: BatchInput[], keep?: string[]): Promise<unknown>;
  status(id?: string, waitSeconds?: number): Promise<ReturnType<typeof summary>>;
  control(id: string, action: Action, expectedRun?: string, approveVaultMoves?: boolean): Promise<ReturnType<typeof summary>>;
  task(id: string, cancel: boolean): Promise<ReturnType<typeof receipt> | undefined>;
  checkIdle(): Promise<void>;
}
export type Timings = Record<string, { calls: number; ms: number; errors: number }>;
export interface BatchEntry {
  id: string; label: string; slot: number; stage: string; status: string;
  vaultMoves?: VaultMove[]; vaulted?: string[];
  socketCount: number; changed: number; attempts: number; waits: number;
  pendingSockets?: number; leastPending?: number;
  progressAt?: number; progressKey?: string;
  check?: { observed?: Operation['latestGear']; freshReads?: number; equips?: Operation['equips']; snapshotSent: boolean;
    expectedIds: string[]; kind: 'rejected' | 'readback' | 'throttle' | 'continuing' | 'blocked' | 'confirmed' };
  confirmedMint?: string; verifiedPlugs?: number; unreportedPlugs?: number;
  timing: Timings; started?: number; ended?: number; reason?: string;
}
export interface Batch {
  id: string; since: number; member: Membership; characterId: string;
  status: 'preview' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  entries: BatchEntry[]; index: number; created: number; expires: number;
  vaultApproved?: boolean;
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
    if (!this.items.has(id)) this.items.set(id, super.item<ItemDetails>(member, id, [300, 305, 307, 310]).then(v => structuredClone(v)));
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
      moved.bucketHash = (await this.definition(itemDefinition, moved.itemHash))?.inventory?.bucketTypeHash ?? moved.bucketHash;
      const old = equipped.findIndex(i => i.bucketHash === moved.bucketHash);
      if (old >= 0) {
        const [displaced] = equipped.splice(old, 1);
        inventory.push({ ...displaced, transferStatus: (displaced.transferStatus ?? 0) & ~1 });
      }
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
  since: number, store: OperationStorage, keep: string[] = []) {
  const now = Date.now();
  const batch: Batch = { id: crypto.randomUUID(), member, characterId, since, status: 'preview', entries: [], index: 0,
    created: now, expires: now + 15 * 60_000, next: 0, previewTiming: {} };
  const profile = await measure(batch.previewTiming, 'profile', () => base.profile<GearProfile>(member, [...inventoryComponents, 206, 305,
    ...(builds.some(b => b.sockets.some(s => armorMod(s.plugHash))) ? [103,300,304] : [])]));
  const client = new PreviewClient(base, batch.previewTiming, structuredClone(profile));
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
  // Vault inventory rows use the storage bucket, so resolve real slots
  // before deciding whether a later build will need a displaced item.
  const requestedBuckets = await Promise.all(builds.map(async (input, i) =>
    Promise.all(input.itemIds.map(async id => {
      const item = owned.get(id);
      if (!item) throw new Error('Missing item in build ' + (i + 1));
      const def = await client.definition(itemDefinition, item.itemHash) ?? await client.definition(itemDefinition, item.itemHash);
      const bucket = def?.inventory?.bucketTypeHash ?? (item.location !== 'vault' ? item.bucketHash : undefined);
      if (!def || !bucket || !gearSlots[bucket])
        throw new Error('Build ' + (i + 1) + ' requested ' + id + ' from ' + item.location + '. Equipment definition unavailable. Refresh this preview.');
      return bucket;
    }))));
  const displaced = new Set<string>();
  const protectedIds = new Set(keep);
  // Restore starting plugs when a later build omits the socket.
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
    const buckets = requestedBuckets[i];
    for (const original of initial) if (!buckets.includes(original.bucket)) ids.add(original.id);
    const origin = (id: string) => input.itemIds.includes(id) ? 'requested' :
      client.snapshot.characterEquipment?.data?.[characterId]?.items.some(i => i.itemInstanceId === id) ? 'retained' : 'restored';
    for (const id of ids) if (!input.itemIds.includes(id)) {
      const item = owned.get(id)!;
      if (!(await client.definition(itemDefinition, item.itemHash) ?? await client.definition(itemDefinition, item.itemHash)))
        throw new Error('Build ' + (i + 1) + ' ' + origin(id) + ' starting gear ' + id + '. Definition unavailable. Refresh this preview.');
    }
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
    const future = new Set(builds.slice(i + 1).flatMap(b => b.itemIds));
    // Omitted slots can restore the character's starting equipment.
    for (const original of initial) if (requestedBuckets.slice(i + 1).some(b => !b.includes(original.bucket)))
      future.add(original.id);
    const result = await applyBuild(client, member, { ...op.selection, preview: true }, journal, true,
      { keep: protectedIds, future, displaced });
    if (result.status === 'blocked' && 'problems' in result && result.problems?.some(p => 'suggestion' in p))
      throw new PreviewBlocked({ build:i+1, slot, problems:result.problems, next:'Resolve inventory space and preview again. No changes made.' });
    if ('armor' in result && result.armor?.length && result.status === 'blocked') {
      const issues = result.armor.map(piece => ({ ...piece,
        affectedSlots: builds.flatMap((b,n) => b.sockets.some(s => s.itemId === piece.itemId) ? [b.slot ?? 'build ' + (n+1)] : []) }));
      throw new PreviewBlocked({ build: i + 1, slot, armor: issues, problems: result.problems,
        next: 'Resolve this piece once across the affected builds. Preview again after any revision or in-game upgrade.' });
    }
    if (!('gear' in result) || !result.gear || !('sockets' in result) || !result.sockets)
      throw new Error('Build ' + (i + 1) + ' could not be previewed. ' + JSON.stringify(result).slice(0, 900));
    const changes = result.sockets.filter(s => !s.alreadyInstalled);
    for (const s of changes) {
      const map = originals.get(s.itemId) ?? new Map<number, number>();
      if (!map.has(s.socketIndex) && s.previousPlug) map.set(s.socketIndex, s.previousPlug);
      originals.set(s.itemId, map);
    }
    const label = input.label ?? describeStyle(op.presets!).name;
    for (const row of result.gear) if (row.replaces) displaced.add(row.replaces);
    batch.entries.push({ id, label, slot, vaultMoves:op.vaultMoves, stage: 'preview', status: 'waiting', changed: 0, socketCount: changes.length,
      attempts: 0, waits: 0, timing: {} });
    previews.push({ label, slot, vaultMoves:op.vaultMoves, overwrite: occupied(row), armor: result.armor, before: result.before, appearance: describeStyle(op.presets!),
      releaseFirst: result.releaseFirst, gear: result.gear.map(p => ({ ...p, origin: origin(p.itemId) })),
      changes: changes.map(({ itemId, socketIndex, plugHash, mod }) => ({ itemId, socketIndex, plugHash, mod,
        origin: input.sockets.some(s => s.itemId === itemId && s.socketIndex === socketIndex) ? 'requested' : 'restored' })) });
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
  const current = b.entries[b.index];
  const message = b.status === 'completed' ? confirmation : b.status === 'running'
    ? 'Working on slot ' + b.entries[b.index]?.slot + '. ' + (current?.reason ? current.reason + ' ' : '') + confirmation
    : 'Queue ' + b.status + '. ' + confirmation + (b.reason ? ' ' + b.reason : '');
  return { batchId:b.id, characterId:b.characterId, status:b.status, confirmedSlots, outstandingSlots, message,
    vaulted:b.entries.flatMap(e => (e.vaultMoves ?? []).filter(m => e.vaulted?.includes(m.itemId))
      .map(m => ({ slot:e.slot, itemId:m.itemId, name:m.name }))),
    pendingSlots:b.entries.filter(e=>e.attempts && e.status!=='confirmed').map(e=>e.slot),
    untouchedSlots:b.entries.filter(e=>!e.attempts).map(e=>e.slot),
    current:current && {slot:current.slot,stage:current.stage,reason:current.reason,check:current.check},
    nextCheck:b.status==='running'?b.next:undefined,
    run:b.run, expiresAt:(b.started ?? b.created) + 3600000,
    verification:saved.map(e=>({slot:e.slot, verifiedPlugs:e.verifiedPlugs, unreportedPlugs:e.unreportedPlugs})) };
}

export function summary(b: Batch) {
  const elapsed = b.entries.flatMap(e => e.started !== undefined && e.ended !== undefined ? [e.ended-e.started] : [])
    .sort((a,b) => a-b);
  const durationMs = elapsed.length ? { samples: elapsed.length, median: elapsed[Math.ceil(elapsed.length/2)-1],
    p95: elapsed[Math.ceil(elapsed.length*0.95)-1] } : undefined;
  const vaultMoveCount = b.entries.reduce((n,e) => n + (e.vaultMoves?.length ?? 0), 0);
  return { durationMs, vaultMoveCount, requiresVaultApproval: !!vaultMoveCount && !b.vaultApproved, batchId: b.id, characterId: b.characterId, status: b.status, confirmed: b.index, total: b.entries.length,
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
  if ((op.vaultMoves?.length || entry.vaultMoves?.length) &&
      (!b.vaultApproved || JSON.stringify(op.vaultMoves) !== JSON.stringify(entry.vaultMoves)))
    return stopBatch(b, 'blocked', 'The vault moves are unapproved or changed. Review a new preview.');
  if (b.index && !op.earliestMint) {
    const prior = b.entries[b.index - 1];
    op.earliestMint = prior.confirmedMint ?? prior.check?.observed?.mintedAt;
  }
  const client = new TimedClient(base, entry.timing);
  entry.started ??= Date.now();
  entry.attempts++;
  entry.status = 'running';
  const journal = new Journal(entry.id, op, store);
  const wait = (reason: string, ms: number) => {
    entry.reason = reason;
    const key = JSON.stringify([entry.changed, op.equips?.length, Object.keys(op.writes).length, !!op.verifyOnly]);
    const remaining = entry.pendingSockets;
    if (entry.progressKey !== key || (remaining !== undefined && remaining < (entry.leastPending ?? Infinity))) {
      entry.leastPending = remaining;
      entry.progressKey = key;
      entry.progressAt = Date.now();
      entry.waits = 0;
    }
    entry.waits++;
    if (Date.now() - entry.progressAt! >= 90000 || entry.waits > 60) {
      entry.status = 'paused';
      entry.reason = reason + ' No further progress. Check current gear and slot before resuming this collection.';
      stopBatch(b, 'paused', entry.reason);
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
    entry.vaulted = op.vaulted;
    entry.stage = 'stage' in result ? result.stage ?? 'gear' : 'gear';
    entry.changed = Object.keys(op.writes).filter(k => k.startsWith('socket:') && op.writes[k] === 'accepted').length;
    entry.pendingSockets = 'pendingSockets' in result ? result.pendingSockets : undefined;
    const reason = ('reason' in result && result.reason) || ('error' in result && result.error) ||
      ('failed' in result && result.failed?.error) || ('problems' in result && result.problems?.[0]?.reason) || 'Check current gear before resuming.';
    entry.check = { observed: op.latestGear, freshReads: op.freshReads, equips: op.equips, snapshotSent: !!op.writes.save,
      expectedIds: op.selection.itemIds, kind: op.retryAfterMs ? 'throttle' : result.status === 'saved' ? 'confirmed' :
        result.status === 'blocked' ? 'blocked' : op.equips?.at(-1)?.items.some(r => r.code && r.code !== 1) ? 'rejected' :
        op.writes.save || 'waitingForReadback' in result ? 'readback' : 'continuing' };
    if (result.status === 'saved') op.completed = true;
    await journal.persist();
    if (result.status === 'saved') {
      if ('readback' in result && result.readback) {
        entry.verifiedPlugs = result.readback.confirmedPlugs;
        entry.unreportedPlugs = result.readback.unreportedPlugs;
      }
      if ('profileMintedAt' in result) entry.confirmedMint = result.profileMintedAt;
      entry.status = 'confirmed';
      entry.reason = undefined;
      entry.ended = Date.now();
      b.index++;
      if (b.index === b.entries.length) stopBatch(b, 'completed');
      else b.next = Date.now();
    } else if ('waitingForReadback' in result && result.waitingForReadback) {
      wait(reason, result.retryAfterMs);
    } else if (result.status === 'continue') {
      entry.reason = undefined;
      entry.waits = 0;
      b.next = Date.now();
    } else if (op.writes.save || op.retryAfterMs) {
      const ms = Math.max(op.retryAfterMs ?? 0, 2000);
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
