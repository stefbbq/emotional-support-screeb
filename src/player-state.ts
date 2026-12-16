import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { LiveBungieClient, type BungieClient, type DefinitionCache } from './bungie.ts';
import { BatchRunner } from './batch-runner.ts';
import type { LootState, PlayerServices } from './loot.ts';
import { createDestinyMcp } from './tools.ts';
import { handleMcp } from './mcp-tasks.ts';
import { ReviewClient } from './review-client.ts';
import type { Operation } from './operations.ts';

// Keep only a revocation cutoff while old grants could still be presented from KV.
export const grantLifetimeSeconds = 30 * 24 * 60 * 60;
const cutoffLifetime = (grantLifetimeSeconds + 86400) * 1000;

export abstract class PlayerBase<Env extends { BUNGIE_API_KEY: string; MCP_RESOURCE: string; ONBOARDING_SESSION_KEY: string }> extends DurableObject<Env> {
  private queue: Promise<void> = Promise.resolve();
  protected readonly definitions: DefinitionCache = new Map();
  protected abstract resolveBatch(token: string, since: number): Promise<BungieClient>;
  private readonly runner = new BatchRunner(this.ctx.storage, this.env.ONBOARDING_SESSION_KEY,
    run => this.serialize(run), since => this.authorized(since), (token, since) => this.resolveBatch(token, since));

  serialize<T>(run: () => Promise<T>): Promise<T> {
    const task = this.queue.then(run);
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  getLoot(key: string) {
    return this.ctx.storage.get<LootState>(key);
  }

  async storeLoot(key: string, value: LootState) {
    await this.ctx.storage.put(key, value);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || value.expiresAt < alarm) await this.ctx.storage.setAlarm(value.expiresAt);
  }

  async authorized(since: number) {
    const cutoff = await this.ctx.storage.get<number>('revokedThrough');
    return cutoff === undefined || since > cutoff;
  }

  async hasLootHistory() {
    const records = await this.ctx.storage.list<LootState>({ prefix: 'loot:' });
    return [...records.values()].some(record => record.expiresAt > Date.now());
  }

  async clearPlayerData(disconnect: boolean, signedInAt: number) {
    return this.serialize(async () => {
      if (!await this.authorized(signedInAt)) return false;
      const storage = this.ctx.storage;
      await storage.transaction(async tx => {
        const keys = await tx.list({ prefix: 'loot:' });
        if (keys.size) await tx.delete([...keys.keys()]);
        if (disconnect) {
          const now = Date.now();
          await tx.put('revokedThrough', now);
          const plans = await tx.list({ prefix: 'plan:' });
          if (plans.size) await tx.delete([...plans.keys()]);
          const receipts = await tx.list({prefix:'receipt:'});
          if (receipts.size) await tx.delete([...receipts.keys()]);
          await this.runner.clear(tx);
          await tx.setAlarm(now + cutoffLifetime);
        }
      });
      return true;
    });
  }

  async alarm() {
    await this.serialize(async () => {
      const queueNext = await this.runner.tick();
      const stored = await this.ctx.storage.list<LootState>({ prefix: 'loot:' });
      const plans = await this.ctx.storage.list<Operation>({ prefix: 'plan:' });
      const receipts = await this.ctx.storage.list<{expiresAt:number}>({prefix:'receipt:'});
      const now = Date.now();
      const expired: string[] = [];
      let next = queueNext;
      const reviewExpires = await this.ctx.storage.get<number>('reviewExpires');
      if (reviewExpires !== undefined) {
        if (reviewExpires <= now) expired.push('review', 'reviewExpires');
        else next = Math.min(next, reviewExpires);
      }
      const cutoff = await this.ctx.storage.get<number>('revokedThrough');
      if (cutoff !== undefined) {
        if (cutoff + cutoffLifetime <= now) expired.push('revokedThrough');
        else next = Math.min(next, cutoff + cutoffLifetime);
      }
      for (const [key, loot] of [...stored, ...plans, ...receipts]) {
        if (loot.expiresAt <= now) expired.push(key);
        else next = Math.min(next, loot.expiresAt);
      }
      if (expired.length) await this.ctx.storage.delete(expired);
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    });
  }

  async fetch(request: Request) {
    // Only the main Worker holds the binding. It supplies the verified grant for this request.
    const accessToken = request.headers.get('x-screeb-bungie-token');
    const review = request.headers.get('x-screeb-review');
    if (Boolean(accessToken) === Boolean(review)) return new Response('Unauthorized', { status: 401 });
    const canWrite = request.headers.get('x-screeb-write') === '1';
    const since = Number(request.headers.get('x-screeb-authorized-at'));
    if (!await this.authorized(since)) return new Response('Connection revoked', { status: 401 });
    const expires = since + grantLifetimeSeconds * 1000;
    if (review && !await this.ctx.storage.get('reviewExpires')) {
      await this.ctx.storage.transaction(async tx => {
        await tx.put('reviewExpires', expires);
        await tx.setAlarm(expires);
      });
    }
    const client = review ? new ReviewClient(this.ctx.storage, since, review === 'full', canWrite)
      : new LiveBungieClient(this.env.BUNGIE_API_KEY, accessToken!, this.definitions);
    const plans = this.runner.plans(since);
    const services: PlayerServices = {
      ...plans,
      batch: this.runner.tools(since, client, request.headers.get('x-screeb-batch-access') ?? '', canWrite),
      storePlan: async (id, value) => {
        if (!canWrite) throw new Error('Gear permission required.');
        await plans.storePlan(id, value);
      },
      getLoot: key => this.getLoot(key),
      storeLoot: (key, value) => this.storeLoot(key, review ? { ...value, expiresAt: Math.min(value.expiresAt, expires) } : value),
      // Recheck queued operations after any intervening account deletion.
      serialize: run => this.serialize(async () => {
        if (!await this.authorized(since)) throw new Error('Connection revoked.');
        return run();
      }),
    };
    return handleMcp(request,services.batch,canWrite,Boolean(review),async (message,native) => {
      const server = createDestinyMcp(client, canWrite, services, this.env.MCP_RESOURCE, Boolean(review),native);
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      try {
        await server.connect(transport);
        return await transport.handleRequest(message);
      } finally {
        await server.close();
      }
    });
  }
}
