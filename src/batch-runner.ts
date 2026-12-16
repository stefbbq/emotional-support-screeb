import type { BungieClient } from './bungie.ts';
import type { Operation, OperationStorage } from './operations.ts';
import { PreviewBlocked, previewBatch, stepBatch, stopBatch, summary, receipt, type BatchTools, type Batch } from './batch.ts';

const key = 'buildQueue';
const accessKey = 'buildQueueAccess';
const signalKey = 'buildQueueStop';
const minute = 60_000;
type Signal = { id: string; action: 'pause' | 'cancel' };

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
  constructor(private storage: DurableObjectStorage, private secret: string,
    private serialize: <T>(run: () => Promise<T>) => Promise<T>,
    private authorized: (since: number) => Promise<boolean>,
    private resolve: (token: string, since: number) => Promise<BungieClient>) {}

  async clear(tx: DurableObjectTransaction) {
    await tx.delete([key, accessKey, signalKey]);
  }

  async schedule(at: number) {
    const alarm = await this.storage.getAlarm();
    if (alarm === null || at < alarm) await this.storage.setAlarm(at);
  }

  plans(since: number): OperationStorage {
    const planKey = (id: string) => 'plan:' + since + ':' + id;
    return {
      recentPlans: async () => [...(await this.storage.list<Operation>({ prefix: 'plan:' })).values()],
      getPlan: id => this.storage.get<Operation>(planKey(id)),
      storePlan: async (id, value) => {
        if (!await this.authorized(since)) throw new Error('Connection revoked.');
        await this.schedule(value.expiresAt);
        await this.storage.put(planKey(id), value);
      },
    };
  }

  tools(since: number, client: BungieClient, token: string, canWrite: boolean): BatchTools {
    const get = async (id?: string) => {
      const b = await this.storage.get<Batch>(key);
      if (id && b?.since === since && id !== b.id)
        throw new Error('This preview has been superseded. Review the current collection before starting it.');
      if (!b || b.since !== since || (id && id !== b.id) || b.expires <= Date.now())
        throw new Error('No matching collection for this connection. It may have expired.');
      return b;
    };
    const check = async () => {
      if (!canWrite || !await this.authorized(since)) throw new Error('Gear permission is required.');
    };
    const tools: BatchTools = {
      checkIdle: async () => {
        const b = await this.storage.get<Batch>(key);
        if (b?.status === 'running' && b.expires > Date.now()) throw new Error('A loadout batch is running. Pause or cancel it before changing gear separately.');
      },
      status: async (id, waitSeconds = 0) => {
        // Never wait inside serialize(). Alarms and stop requests need that lock.
        const deadline = Date.now() + waitSeconds * 1000;
        let b = await get(id);
        const run = b.run?.id;
        while (b.status === 'running' && Date.now() < deadline && b.run?.id === run) {
          await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
          b = await get(b.id);
        }
        const entry = b.entries[b.index];
        const op = entry && await this.plans(since).getPlan(entry.id);
        return { ...summary(b), currentWrites: op?.writes, equipmentAttempts: op?.equips };
      },
      task: async (id, cancel) => {
        await check();
        const b = await this.storage.get<Batch>(key);
        if (b?.since===since && b.run?.id===id && b.expires>Date.now() && b.status==='running') {
          if (!cancel) return receipt(b);
          return (await tools.control(b.id,'cancel',id)).outcome;
        }
        const saved = await this.storage.get<ReturnType<typeof receipt>>('receipt:'+since+':'+id);
        return saved && saved.expiresAt>Date.now() ? saved : undefined;
      },
      preview: async (member, characterId, builds, keep) => this.serialize(async () => {
        await check();
        const old = await this.storage.get<Batch>(key);
        if (old && old.expires > Date.now() && (['running', 'paused'].includes(old.status) ||
            (old.since !== since && ['preview','blocked'].includes(old.status))))
          throw new Error('Finish or cancel the previous collection first.');
        const result = await previewBatch(client, member, characterId, builds, since, this.plans(since), keep).catch(error => {
          if (error instanceof PreviewBlocked) return error;
          throw error;
        });
        if (result instanceof PreviewBlocked) return { status: 'blocked', ...result.details, snapshotSent: false };
        const { batch, previews } = result;
        await this.schedule(batch.expires);
        await this.storage.transaction(async tx => {
          await this.clear(tx);
          await tx.put(key, batch);
        });
        return { ...summary(batch), preview: previews, nextStep: batch.entries.some(e => e.vaultMoves?.length) ?
          'Show all outgoing vault items, incoming gear and slot changes together. After explicit player approval, start with this batch ID and approveVaultMoves set to true. To protect items, preview again with keepOnCharacter.' :
          'Show the player each slot and change. Start by batchId only after approval of the entire collection.' };
      }),
      control: async (id, action, expectedRun, approveVaultMoves) => {
        await check();
        if (action === 'pause' || action === 'cancel') {
          const active = await get(id);
          if (expectedRun && active.run?.id!==expectedRun) throw Error('This task has ended.');
          if (active.status === 'running') await this.storage.put(signalKey, { id, action });
        }
        return this.serialize(async () => {
          await check();
          const b = await get(id);
          if (expectedRun && (b.run?.id!==expectedRun || b.status!=='running')) return summary(b);
          if (action === 'cancel' || action === 'pause') {
            if (action === 'cancel' && b.status !== 'completed') stopBatch(b, 'cancelled', 'Stopped. Already applied changes remain.');
            if (action === 'pause' && b.status === 'running') stopBatch(b, 'paused', 'Paused by player.');
            await this.finish(b);
            return summary(b);
          }
          if (b.status === 'running' || b.status === 'completed') return summary(b);
          if (action === 'start' ? b.status !== 'preview' : !['paused', 'blocked'].includes(b.status))
            throw new Error('This collection cannot ' + action + ' from ' + b.status + '.');
          if (b.entries.some(e => e.vaultMoves?.length) && !b.vaultApproved) {
            if (!approveVaultMoves || action !== 'start')
              throw new Error('Show the proposed vault moves and get player approval before starting with approveVaultMoves set to true.');
            b.vaultApproved = true;
          }
          const access = await cipher(this.secret, b, token, true);
          await this.resolve(token, since);
          b.started ??= Date.now();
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
            const op = await store.getPlan(e.id);
            if (!op || op.batchId !== b.id || op.expiresAt <= Date.now()) throw new Error('Plan expired. Preview the collection again.');
            op.expiresAt = b.expires;
            await store.storePlan(e.id, op);
          }
          await this.storage.transaction(async tx => {
            await tx.delete(signalKey);
            await tx.put(accessKey, access);
            await tx.put(key, b);
            await tx.setAlarm(b.next);
          });
          return summary(b);
        });
      },
    };
    return tools;
  }

  private async finish(b: Batch) {
    await this.storage.transaction(async tx => {
      if (b.run) {
        b.run.updated = b.finished ?? Date.now();
        const outcome = receipt(b);
        const archive = 'receipt:'+b.since+':'+b.run.id;
        if (!await tx.get(archive)) await tx.put(archive, outcome);
      }
      await tx.put(key, b);
      await tx.delete([accessKey, signalKey]);
      const alarm = await tx.getAlarm();
      if (alarm === null || b.expires < alarm) await tx.setAlarm(b.expires);
    });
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
      return s?.id === b.id ? s.action : undefined;
    };
    try {
      const access = await this.storage.get<string>(accessKey);
      if (!access || !await this.authorized(b.since)) throw new Error('Authorization expired.');
      const token = await cipher(this.secret, b, access, false);
      const client = await this.resolve(token, b.since);
      const plans = this.plans(b.since);
      plans.beforeWrite = async () => {
        if (await signal() || Date.now() >= b.expires || !await this.authorized(b.since)) throw new Error('Queue interrupted.');
      };
      if (!await signal()) await stepBatch(b, client, plans);
    } catch {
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
    return Math.min(b.expires, b.next);
  }
}
