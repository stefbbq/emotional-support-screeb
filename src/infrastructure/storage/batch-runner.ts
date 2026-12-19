import { PendingProfile, type BungieClient } from '../../domain/game.ts';
import type { Operation, OperationStorage } from '../../application/execution/operations.ts';
import { PreviewBlocked, previewBatch, advanceQueue, stopBatch, summary, receipt, type BatchTools, type Batch } from '../../application/queue/batch.ts';

import { attemptMetrics, counters, type QueueMetrics } from '../../application/queue/metrics.ts';
import { phase } from '../../application/queue/transitions.ts';
import { ensureIndex, indexExpiry } from './expiry.ts';
import { wake } from './alarm.ts';

const key = 'buildQueue';
const accessKey = 'buildQueueAccess';
const signalKey = 'buildQueueStop';
const minute = 60_000;
type StoredAccess = { encrypted:string; grantId:string; expiresAt:number };
type Signal = { id: string; run?: string; action: 'pause' | 'cancel' };

// A short-lived encrypted reference to the original MCP access grant. Never persist
// a Bungie token or refresh token. Revalidate the grant on every alarm.
async function cipher(secret: string, batch: Batch, value: string, encrypt: boolean) {
  const raw = Buffer.from(secret, 'base64url');
  if (raw.length !== 32) throw new Error('Queue encryption is unavailable.');
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const data = Buffer.from(value, encrypt ? 'utf8' : 'base64url');
  const iv = encrypt ? crypto.getRandomValues(new Uint8Array(12)) : data.subarray(0, 12);
  const additionalData = new TextEncoder().encode('screeb/batch/v1/' + batch.id + '/' + batch.since);
  const algorithm = { name: 'AES-GCM', iv, additionalData };
  if (!encrypt) return Buffer.from(await crypto.subtle.decrypt(algorithm, aes, data.subarray(12))).toString('utf8');
  return Buffer.concat([iv, Buffer.from(await crypto.subtle.encrypt(algorithm, aes, data))]).toString('base64url');
}

export class BatchRunner {
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  // Previews are disposable. Only a successful start creates durable work.
  private drafts = new Map<string,{since:number; expires:number; batch?:Batch; plans:Map<string,Operation>}>();
  private remember(id:string, draft:{since:number; expires:number; batch?:Batch; plans:Map<string,Operation>}) {
    for (const [key,value] of this.drafts) if(value.expires<=Date.now()) this.drafts.delete(key);
    if(this.drafts.size>=12) this.drafts.delete(this.drafts.keys().next().value!);
    this.drafts.set(id,structuredClone(draft));
  }

  discardDrafts(){this.drafts.clear();}

  previews(since:number):OperationStorage {
    return {
      recentPlans:this.plans(since).recentPlans,
      getPlan:async id=>{
        const draft=this.drafts.get(id);
        return draft?.since===since && draft.expires>Date.now()?structuredClone(draft.plans.get(id)):undefined;
      },
      storePlan:async(id,op)=>this.remember(id,{since,expires:op.expiresAt,plans:new Map([[id,op]])}),
    };
  }
  private notify() {
    this.generation++;
    for (const wake of this.listeners) wake();
  }

  private changed(version: number, wait: number) {
    return new Promise<void>(resolve => {
      if (version !== this.generation || wait <= 0) return resolve();
      const wake = () => { clearTimeout(timer); this.listeners.delete(wake); resolve(); };
      const timer = setTimeout(wake,wait);
      this.listeners.add(wake);
    });
  }

  constructor(private storage: DurableObjectStorage, private secret: string,
    private serialize: <T>(run: () => Promise<T>) => Promise<T>,
    private authorized: (since: number) => Promise<boolean>,
    private resolve: (token: string, since: number, verified?:(grantId:string, expiresAt:number)=>void) => Promise<BungieClient>,
    private report?: (metrics:QueueMetrics)=>void) {}

  async clear(tx: DurableObjectTransaction) {
    await tx.delete([key, accessKey, signalKey]);
  }

  // A running batch advances only on its alarm. Restore one lost to repeated alarm failures.
  private async rearm(b: Batch) {
    if (b.status === 'running' && b.expires > Date.now()) await wake(this.storage, Math.max(b.next, Date.now()));
  }

  plans(since: number): OperationStorage {
    const planKey = (id: string) => 'plan:' + since + ':' + id;
    return {
      recentPlans: async () => {
        await ensureIndex(this.storage);
        const refs = await this.storage.list<string>({prefix:'reserved:'});
        const plans = await Promise.all([...refs.values()].map(id => this.storage.get<Operation>(id)));
        return plans.filter(p => !!p && p.expiresAt > Date.now()) as Operation[];
      },
      getPlan: id => this.storage.get<Operation>(planKey(id)),
      storePlan: async (id, value) => {
        if (!await this.authorized(since)) throw new Error('Connection revoked.');
        const name = planKey(id);
        await this.storage.transaction(async tx => {
          const old = await tx.get<Operation>(name);
          await indexExpiry(tx,name,value,old);
          if (value.writes.save && !old?.writes.save) await tx.put('reserved:'+name,name);
          if (!value.writes.save && old?.writes.save) await tx.delete('reserved:'+name);
          await tx.put(name,value);
        });
      },
    };
  }

  tools(since: number, client: BungieClient, token: string, canWrite: boolean): BatchTools {
    const get = async (id?: string) => {
      const b = await this.storage.get<Batch>(key);
      const draft=id && this.drafts.get(id);
      if(draft && draft.since===since && draft.expires>Date.now() && draft.batch && b?.id!==id)
        return structuredClone(draft.batch);
      if (id && b?.since === since && id !== b.id)
        throw new Error('This preview has been superseded. Review the current collection before starting it.');
      if (!b || b.since !== since || (id && id !== b.id) || b.expires <= Date.now())
        throw new Error('No matching collection for this connection. It may have expired.');
      return b;
    };
    const check = async () => {
      if (!canWrite || !await this.authorized(since)) throw new Error('Gear permission is required.');
    };
    // Only a newer, fully verified token from the original authorization can
    // replace the running credential. Never renew a paused or superseded run.
    const renew = async (b:Batch) => {
      if (!token || !canWrite || b.status!=='running' || !b.run) return;
      const old = await this.storage.get<string|StoredAccess>(accessKey);
      if (!old || typeof old==='string' || await cipher(this.secret,b,old.encrypted,false)===token) return;
      let replacement:StoredAccess | undefined;
      const encrypted=await cipher(this.secret,b,token,true);
      await this.resolve(token,since,(grantId,expiresAt)=>{
        if (grantId===old.grantId && expiresAt>old.expiresAt) replacement={grantId,expiresAt,encrypted};
      });
      if (!replacement || !await this.authorized(since)) return;
      await this.storage.transaction(async tx=>{
        const active=await tx.get<Batch>(key);
        const current=await tx.get<StoredAccess>(accessKey);
        if (active?.status==='running' && active.id===b.id && active.run?.id===b.run?.id &&
            active.since===since && active.expires>Date.now() && current?.encrypted===old.encrypted &&
            !await tx.get(signalKey)) await tx.put(accessKey,replacement);
      });
    };
    const tools: BatchTools = {
      checkIdle: async (target) => {
        const b = await this.storage.get<Batch>(key);
        if (target && b && b.expires>Date.now() && b.characterId===target.characterId &&
            b.member.membershipId===target.membershipId && ['blocked','paused'].includes(b.status) &&
            b.entries.slice(b.index).some(e=>e.slot===target.slot))
          throw Error('A paused build owns this slot. Resume, revise or cancel it before saving here.');
        if (b?.status === 'running' && b.expires > Date.now()) throw new Error('A loadout batch is running. Pause or cancel it before changing gear separately.');
      },
      status: async (id, waitSeconds = 0) => {
        // Never wait inside serialize(). Alarms and stop requests need that lock.
        const deadline = Date.now() + waitSeconds * 1000;
        let version = this.generation;
        let b = await get(id);
        await renew(b).catch(()=>{});
        await this.rearm(b).catch(()=>{});
        const run = b.run?.id;
        while (b.status === 'running' && Date.now() < deadline && b.run?.id === run) {
          await this.changed(version,deadline-Date.now());
          version = this.generation;
          b = await get(b.id);
        }
        const entry = b.entries[b.index];
        const op = entry && await this.plans(since).getPlan(entry.id);
        return { ...summary(b), currentWrites: op?.writes, equipmentAttempts: op?.equips };
      },
      task: async (id, cancel, choice) => {
        await check();
        const b = await this.storage.get<Batch>(key);
        if (b?.since===since && b.run?.id===id && b.expires>Date.now() && b.status==='running') {
          if (choice) return;
          if (!cancel) {
            await renew(b).catch(()=>{});
            return receipt(b);
          }
          return (await tools.control(b.id,'cancel',id)).outcome;
        }
        const archive = 'receipt:'+since+':'+id;
        type Saved = ReturnType<typeof receipt> & {requestedAction?: string};
        const saved = await this.storage.get<Saved>(archive);
        if (!saved || saved.expiresAt<=Date.now()) return;
        const active = b?.since===since && b.run?.id===id && b.expires>Date.now() &&
          (b.status==='paused' || b.status==='blocked') && saved.decision?.revision===id;
        if (!active || saved.requestedAction) return choice ? undefined : saved;
        if (cancel) return (await tools.control(b.id,'cancel',id)).outcome;
        if (!choice) return {...saved,awaitingChoice:true};
        // Form replies record a preference only. A revised plan must still
        // be previewed and approved through the normal tool controls.
        return this.storage.transaction(async tx=>{
          const live=await tx.get<Batch>(key);
          const current=await tx.get<Saved>(archive);
          if (!current || current.requestedAction || live?.run?.id!==id ||
              live.since!==since || live.status!==b.status || live.expires<=Date.now()) return;
          const allowed = current.decision?.vaultApproval ? 'approveVaultMoves' : 'resume';
          if (choice!=='defer' && choice!==allowed) throw Error('Invalid recovery choice.');
          const answered = {...current,requestedAction:choice};
          await tx.put(archive,answered);
          return answered;
        });
      },
      preview: async (member, characterId, builds, keep, nextBuilds) => {
        const plans = new Map<string,Operation>();
        const cache = {...this.previews(since),storePlan:async(id:string,op:Operation)=>{plans.set(id,op)}};
        const result = await previewBatch(client, member, characterId, builds, since, cache, keep, undefined, nextBuilds).catch(error => {
          if (error instanceof PendingProfile) return { status:'waiting', reason:error.message, freshness:error.details, retryAfterMs:2000, snapshotSent:false };
          if (error instanceof PreviewBlocked) return error;
          throw error;
        });
        if ('status' in result) return result;
        if (result instanceof PreviewBlocked) return { status: 'blocked', ...result.details, snapshotSent: false };
        const { batch, previews } = result;
        // New previews include making room. Older records retain their original scope.
        batch.makeRoom=true;
        this.remember(batch.id,{since,expires:batch.expires,batch,plans});
        return { ...summary(batch), preview: previews,
          nextStep:'Start the approved builds by batch ID. The queue automatically vaults the minimum necessary carried gear. Report moves afterward. Obtain explicit approval for overwrites.' };
      },
      control: async (id, action, expectedRun, approveVaultMoves, replacement) => {
        await check();
        if (action === 'pause' || action === 'cancel') {
          const active = await get(id);
          if (expectedRun && active.run?.id!==expectedRun) throw Error('This task has ended.');
          if (active.status === 'running') await this.storage.put(signalKey, { id, action, run:active.run?.id });
        }
        return this.serialize(async () => {
          await check();
          const b = await get(id);
          const draft=this.drafts.get(id);
          if(draft){
            if(action!=='start'||!draft.batch||draft.since!==since||draft.expires<=Date.now())
              throw Error('Preview expired or invalid. Preview again.');
            const active=await this.storage.get<Batch>(key);
            if(active && active.expires>Date.now() && ['running','paused','blocked'].includes(active.status))
              throw Error('Finish or explicitly cancel the current collection before starting another.');
          }
          if (expectedRun && b.run?.id !== expectedRun) throw new Error('This decision has been superseded.');
          if (b.version === 2 && b.status==='blocked' && !expectedRun && (action==='resume' || action==='cancel'))
            throw new Error('Supply decision.revision from the current blocked batch.');
          if (replacement && action !== 'revise') throw new Error('Only revise accepts a replacement.');
          if (b.conflictSlot && (action==='skip'||action==='revise')) throw Error('Reconcile the saved slot or cancel before revising the collection.');
          if (action === 'skip' || action === 'revise') {
            if (!expectedRun || !['blocked','paused'].includes(b.status))
              throw new Error('Supply the revision of the current paused or blocked run.');
            const remaining = b.entries.slice(b.index);
            const store = this.plans(since);
            const inputs = await Promise.all(remaining.map(async e => {
              const plan = await store.getPlan(e.id);
              if (!plan || plan.batchId !== id || plan.expiresAt <= Date.now()) throw new Error('Preview expired.');
              if (plan.writes.save && !plan.completed)
                throw new Error('Verify the pending save before changing this collection.');
              const {characterId, ...selection} = plan.selection;
              return {...selection, label:e.label};
            }));
            if (action === 'skip') inputs.shift();
            else if (replacement) {
              if (replacement.slot && replacement.slot !== remaining[0].slot)
                throw new Error('A revision must use the same slot.');
              inputs[0] = {...replacement, slot:remaining[0].slot, label:replacement.label ?? remaining[0].label};
            }
            const skipped = [...(b.skipped ?? []), ...(action==='skip'?[remaining[0].slot]:[])];
            if (!inputs.length) {
              b.skipped = skipped;
              b.entries = b.entries.slice(0,b.index);
              stopBatch(b,'completed','Remaining slot skipped.');
              await this.finish(b);
              return summary(b);
            }
            const revised = await previewBatch(client,b.member,b.characterId,inputs.slice(0,10),since,store,b.keep,undefined,inputs.slice(10)).catch(error=>{
              if (error instanceof PreviewBlocked) return error;
              throw error;
            });
            if (revised instanceof PreviewBlocked) return {...summary(b),revisionBlocked:revised.details,
              nextStep:'The revised preview needs changes. The original collection remains stopped.'};
            const {batch,previews} = revised;
            batch.makeRoom=true;
            batch.previousConfirmed = receipt(b).confirmedSlots;
            batch.skipped = skipped;
            await this.storage.transaction(async tx => {
              await this.clear(tx);
              await tx.put(key,batch);
              await wake(tx,batch.expires);
            });
            this.notify();
            return {...summary(batch),preview:previews,nextStep:'Review all remaining moves and overwrites with the player. Obtain fresh approval before starting this new batch.'};
          }
          if (action === 'cancel' || action === 'pause') {
            if (action === 'cancel' && b.status !== 'completed') stopBatch(b, 'cancelled', 'Stopped. Already applied changes remain.');
            if (action === 'pause' && b.status === 'running') stopBatch(b, 'paused', 'Paused by player.');
            await this.finish(b);
            return summary(b);
          }
          if (b.status === 'running' || b.status === 'completed') {
            await this.rearm(b);
            return summary(b);
          }
          if (action === 'start' ? b.status !== 'preview' : !['paused', 'blocked'].includes(b.status))
            throw new Error('This collection cannot ' + action + ' from ' + b.status + '.');
          if(b.conflictSlot && action==='resume'){
            const conflict=b.entries.find(e=>e.slot===b.conflictSlot);
            if(conflict){conflict.detailChecks=0;conflict.nextDetailCheck=0;}
          }
          const current = b.entries[b.index];
          const approving = action==='resume' && approveVaultMoves===true;
          if (approving && (!expectedRun || !receipt(b).decision?.vaultApproval))
            throw new Error('No matching vault proposal for this revision. Check the current queue.');
          if (b.entries.some(e => e.vaultMoves?.length) && !b.vaultApproved) {
            if ((!b.makeRoom && !approveVaultMoves) || action !== 'start')
              throw new Error('Show the proposed vault moves and get player approval before starting with approveVaultMoves set to true.');
            b.vaultApproved = true;
          }
          const encrypted = await cipher(this.secret, b, token, true);
          let access:string|StoredAccess=encrypted;
          await this.resolve(token, since, (grantId,expiresAt)=>{access={grantId,expiresAt,encrypted};});
          b.started ??= Date.now();
          b.metricBaseline = counters(b);
          b.run = { id:crypto.randomUUID(), created:Date.now(), updated:Date.now() };
          b.status = 'running';
          b.finished = undefined;
          b.reason = undefined;
          b.next = Date.now() + 300;
          b.expires = b.started + 60 * minute;
          if (b.expires <= Date.now()) throw new Error('Collection expired. Preview a new batch.');
          // Preserve the no-progress budget across manual resumes.
          const store = this.plans(since);
          for (const e of b.entries.slice(b.index)) {
            const op = draft ? structuredClone(draft.plans.get(e.id)) : await store.getPlan(e.id);
            if (!op || op.batchId !== b.id || op.expiresAt <= Date.now()) throw new Error('Plan expired. Preview the collection again.');
            if (action==='resume' && e === b.entries[b.index]) { op.reconcileDirect = true; op.lastWriteAt ??= b.created; }
            op.expiresAt = b.expires;
            await store.storePlan(e.id, op);
          }
          await this.storage.transaction(async tx => {
            // Pin the extra moves to both records atomically. A retry with no
            // explicit approval keeps the original plan and cannot vault more.
            if (approving) {
              const planKey = 'plan:'+since+':'+current.id;
              const op = await tx.get<Operation>(planKey);
              const changes = current.proposedMoves!;
              if (!op || op.batchId!==b.id || op.selection.slot!==current.slot || op.writes.save ||
                  JSON.stringify(op.vaultMoves ?? [])!==JSON.stringify(current.vaultMoves ?? []) ||
                  changes.some(move=>!op.selection.itemIds.includes(move.forItemId) ||
                    op.selection.itemIds.includes(move.itemId) || op.protectedIds?.includes(move.itemId) ||
                    op.futureIds?.includes(move.itemId) || op.writes['vault:'+move.itemId] ||
                    op.vaultMoves?.some(m=>m.forItemId===move.forItemId || m.itemId===move.itemId)))
                throw new Error('The vault plan changed. Review a new preview.');
              current.vaultMoves=op.vaultMoves=[...(op.vaultMoves ?? []),...changes];
              b.vaultApproved=true;
              await tx.put(planKey,op);
            }
            if(current){
              delete current.vaultReview;
              delete current.proposedMoves;
              delete current.reason;
            }
            await tx.delete(signalKey);
            await tx.put(accessKey, access);
            await tx.put(key, b);
            await tx.setAlarm(b.next);
          });
          this.drafts.delete(id);
          return summary(b);
        });
      },
    };
    return tools;
  }

  private async finish(b: Batch) {
    const current = b.entries[b.index];
    if (current && b.run) {
      const op = await this.plans(b.since).getPlan(current.id);
      if (op?.batchId === b.id) {
        current.writes = {...op.writes};
        current.vaulted = op.vaulted;
        current.automaticMoves = op.automaticMoves;
        current.check = {...current.check, observed:current.check?.observed ?? op.latestGear, equips:op.equips,
          kind:current.check?.kind ?? 'continuing', expectedIds:op.selection.itemIds,
          snapshotSent:!!(op.writes.save || op.submittedAt)};
      }
    }
    const emit = await this.storage.transaction(async tx => {
      let first = false;
      if (b.run) {
        b.run.updated = b.finished ?? Date.now();
        const outcome = receipt(b);
        const archive = 'receipt:'+b.since+':'+b.run.id;
        const prior = await tx.get<ReturnType<typeof receipt>>(archive);
        first = !prior && !await tx.get('reviewExpires');
        if (!prior || (b.status==='cancelled' && prior.decision)) {
          await indexExpiry(tx,archive,outcome);
          await tx.put(archive, outcome);
        }
      }
      await tx.put(key, b);
      await tx.delete([accessKey, signalKey]);
      await wake(tx,b.expires);
      return first;
    });
    this.notify();
    if (emit) this.report?.(attemptMetrics(b));
  }

  // Called by the same serialized alarm as loot expiration. Intent records are
  // durable before each external write, so a redelivered alarm reconciles state.
  async tick(): Promise<number> {
    const b = await this.storage.get<Batch>(key);
    if (!b) return Infinity;
    if (b.expires <= Date.now()) {
      await this.storage.transaction(tx => this.clear(tx));
      return Infinity;
    }
    if (b.status !== 'running') return b.expires;
    if (b.next > Date.now()) return Math.min(b.expires, b.next);
    const signal = async () => {
      const s = await this.storage.get<Signal>(signalKey);
      return s?.id === b.id && (!s.run || s.run===b.run?.id) ? s.action : undefined;
    };
    try {
      const access = await this.storage.get<string|StoredAccess>(accessKey);
      if (!access || !await this.authorized(b.since)) throw new Error('Authorization expired.');
      const token = await cipher(this.secret, b, typeof access==='string' ? access : access.encrypted, false);
      const client = await this.resolve(token, b.since);
      const plans = this.plans(b.since);
      plans.beforeWrite = async write => {
        if (await signal() || Date.now() >= b.expires || !await this.authorized(b.since)) throw new Error('Queue interrupted.');
        const entry = b.entries[b.index];
        if (entry.stage !== phase(write)) {
          entry.stage = phase(write);
          await this.storage.put(key,b);
          this.notify();
        }
      };
      if (!await signal()) await advanceQueue(b, client, plans);
    } catch (error) {
      console.warn('Queue tick stopped:', error instanceof Error ? error.message : 'unknown error');
      stopBatch(b, 'paused', 'Could not validate access or resume the task. Check this connection and resume with the same batch ID.');
    }
    const action = await signal();
    if (action && (b.status as string) !== 'completed')
      stopBatch(b, action === 'pause' ? 'paused' : 'cancelled', 'Stopped by player. Already applied changes remain.');
    if (b.run) b.run.updated = Date.now();
    if (b.status !== 'running') {
      await this.finish(b);
      return b.expires;
    }
    await this.storage.put(key, b);
    this.notify();
    return Math.min(b.expires, b.next);
  }
}
