import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { LiveBungieClient, type DefinitionCache } from './bungie.ts';
import type { LootState, PlayerServices } from './loot.ts';
import { createDestinyMcp } from './tools.ts';
import { ReviewClient } from './review-client.ts';
import type { Operation } from './operations.ts';

// Keep only a revocation cutoff while old grants could still be presented from KV.
export const grantLifetimeSeconds = 30 * 24 * 60 * 60;
const cutoffLifetime = (grantLifetimeSeconds + 86400) * 1000;

export class PlayerState extends DurableObject<{ BUNGIE_API_KEY: string; MCP_RESOURCE: string }> {
  private queue: Promise<void> = Promise.resolve();
  private readonly definitions: DefinitionCache = new Map();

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
          await tx.setAlarm(now + cutoffLifetime);
        }
      });
      return true;
    });
  }

  async alarm() {
    await this.serialize(async () => {
      const stored = await this.ctx.storage.list<LootState>({ prefix: 'loot:' });
      const plans = await this.ctx.storage.list<Operation>({ prefix: 'plan:' });
      const now = Date.now();
      const expired: string[] = [];
      let next = Infinity;
      const reviewExpires = await this.ctx.storage.get<number>('reviewExpires');
      if (reviewExpires !== undefined) {
        if (reviewExpires <= now) expired.push('review', 'reviewExpires');
        else next = reviewExpires;
      }
      const cutoff = await this.ctx.storage.get<number>('revokedThrough');
      if (cutoff !== undefined) {
        if (cutoff + cutoffLifetime <= now) expired.push('revokedThrough');
        else next = cutoff + cutoffLifetime;
      }
      for (const [key, loot] of [...stored, ...plans]) {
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
    const planKey = (id: string) => 'plan:' + since + ':' + id;
    const services: PlayerServices = {
      recentPlans: async () => [...(await this.ctx.storage.list<Operation>({ prefix: 'plan:' })).values()],
      getPlan: id => this.ctx.storage.get<Operation>(planKey(id)),
      storePlan: async (id, value) => {
        if (!canWrite || !await this.authorized(since)) throw new Error('Connection revoked.');
        const key = planKey(id);
        const storage = this.ctx.storage;
        const alarm = await storage.getAlarm();
        if (alarm === null || value.expiresAt < alarm) await storage.setAlarm(value.expiresAt);
        await storage.put(key, value);
      },
      getLoot: key => this.getLoot(key),
      storeLoot: (key, value) => this.storeLoot(key, review ? { ...value, expiresAt: Math.min(value.expiresAt, expires) } : value),
      // Recheck queued operations after any intervening account deletion.
      serialize: run => this.serialize(async () => {
        if (!await this.authorized(since)) throw new Error('Connection revoked.');
        return run();
      }),
    };
    const client = review ? new ReviewClient(this.ctx.storage, since, review === 'full', canWrite)
      : new LiveBungieClient(this.env.BUNGIE_API_KEY, accessToken!, this.definitions);
    const server = createDestinyMcp(client, canWrite, services, this.env.MCP_RESOURCE, Boolean(review));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  }
}
