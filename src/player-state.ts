import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { BungieClient, type DefinitionCache } from './bungie.ts';
import type { LootState, PlayerServices } from './loot.ts';
import { createDestinyMcp } from './tools.ts';

export class PlayerState extends DurableObject<{ BUNGIE_API_KEY: string }> implements PlayerServices {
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

  async alarm() {
    await this.serialize(async () => {
      const stored = await this.ctx.storage.list<LootState>({ prefix: 'loot:' });
      const now = Date.now();
      const expired: string[] = [];
      let next = Infinity;
      for (const [key, loot] of stored) {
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
    if (!accessToken) return new Response('Unauthorized', { status: 401 });
    const canWrite = request.headers.get('x-screeb-write') === '1';
    const server = createDestinyMcp(new BungieClient(this.env.BUNGIE_API_KEY, accessToken, this.definitions), canWrite, this);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  }
}
