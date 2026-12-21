import { DurableObject } from 'cloudflare:workers'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'

import { DAY_MS, SECOND_MS } from '../shared/time.ts'
import { HTTP_UNAUTHORIZED } from '../shared/http.ts'
import { Refusal } from '../shared/refusal.ts'
import { createProposals } from '../infrastructure/cache/proposals.ts'
import {
  type AccountCache,
  type BungieAccount,
  type BungieClient,
  type DefinitionCache,
  LiveBungieClient,
} from '../infrastructure/bungie/bungie.ts'
import type { QueueMetrics } from '../application/queue/metrics.ts'
import type { BatchRunner } from '../infrastructure/storage/batchRunner.ts'
import type { LootState } from '../application/loot/loot.ts'
import type { ToolContext } from '../interfaces/mcp/tools.ts'
import { type UsageCall, country, platform, toolName } from '../application/usage/calls.ts'
import { clientHint, toolFailed } from '../interfaces/mcp/usage.ts'
import { handleMcp } from '../interfaces/mcp/mcpTasks.ts'
import { ReviewClient } from '../infrastructure/bungie/reviewClient.ts'
import { collectExpired, indexExpiry } from '../infrastructure/storage/expiry.ts'
import { type EvidenceStore, playerReads, profileReaders } from '../infrastructure/cache/playerReads.ts'

// Keep only a revocation cutoff while old grants could still be presented from KV.
const GRANT_LIFETIME_DAYS = 30

export const grantLifetimeSeconds = (GRANT_LIFETIME_DAYS * DAY_MS) / SECOND_MS
const cutoffLifetime = grantLifetimeSeconds * SECOND_MS + DAY_MS
const MAX_ACCOUNTS = 8
const ACCOUNT_TTL_MS = 600_000
const MAX_PLATFORMS = 32
// Evidence that already outlives this window keeps its deadline.
const EVIDENCE_MARGIN_MS = 1_800_000

// The verified grant behind one MCP request. Only the main Worker holds the binding to this object, so only it
// can supply one. Nothing about the grant is read from the request itself.
export type McpGrant = {
  credential: { accessToken: string } | { review: 'full' | 'standard' }
  canWrite: boolean
  authorizedAt: number
  // The caller's own access token, kept so an approved batch can continue after the chat closes.
  batchToken: string
  client: string
  country: string
}

type QueueModules = typeof import('../infrastructure/storage/batchRunner.ts') & typeof import('../infrastructure/storage/queueTools.ts')
type LoadedQueue = QueueModules & { runner: BatchRunner }

export abstract class PlayerBase<
  Env extends { BUNGIE_API_KEY: string; MCP_RESOURCE: string; ONBOARDING_SESSION_KEY: string },
> extends DurableObject<Env> {
  private queue: Promise<void> = Promise.resolve()
  protected readonly definitions: DefinitionCache = new Map()
  protected abstract resolveBatch(
    token: string,
    since: number,
    verified?: (grantId: string, expiresAt: number) => void,
  ): Promise<BungieClient>
  private readonly proposals = createProposals()
  private readonly cache = playerReads()
  private readonly platforms = new Map<number, string>()
  protected abstract reportCall(call: UsageCall): Promise<void>
  protected abstract forgetUsage(): Promise<void>
  // Usage reports stay out of the player queue, so a slow ledger cannot delay
  // batch ticks. Deletion drains the reports in flight and holds back new ones
  // until the revocation cutoff is stored.
  private readonly reports = new Set<Promise<void>>()
  private clearing = 0
  private async report(call: UsageCall, since: number) {
    while (this.clearing) await this.serialize(async () => {})

    const task = (async () => {
      if (await this.authorized(since)) await this.reportCall(call)
    })()

    const settled = task.then(
      () => {},
      () => {},
    )

    this.reports.add(settled)
    void settled.then(() => this.reports.delete(settled))
    return task
  }
  private readonly accounts = new Map<number, { value: BungieAccount; expires: number }>()
  private knownAccount(since: number): AccountCache {
    return {
      get: () => {
        const hit = this.accounts.get(since)

        return hit && hit.expires > Date.now() ? structuredClone(hit.value) : undefined
      },
      set: (value) => {
        this.accounts.delete(since)
        if (this.accounts.size >= MAX_ACCOUNTS) this.accounts.delete(this.accounts.keys().next().value!)
        this.accounts.set(since, { value: structuredClone(value), expires: Date.now() + ACCOUNT_TTL_MS })
      },
    }
  }
  private evidence(since: number): EvidenceStore {
    return {
      update: (key, reduce) =>
        this.ctx.storage.transaction(async (tx) => {
          const cutoff = await tx.get<number>('revokedThrough')

          if (cutoff !== undefined && since <= cutoff) throw new Error('Connection revoked.')
          const previous = await tx.get<Parameters<typeof reduce>[0]>(key)
          const value = reduce(previous)

          if (previous !== value && (value.changedAt || value.expected || previous?.expected)) {
            if (previous && previous.expiresAt > Date.now() + EVIDENCE_MARGIN_MS) value.expiresAt = previous.expiresAt
            await indexExpiry(tx, key, value, previous)
            await tx.put(key, value)
          }

          return value
        }),
    }
  }
  // The queue and the tools pull in the bundled game data, about 70 ms and 26 MB to evaluate. Loading both on
  // first use keeps that out of isolate startup, so the site, sign-in and the usage and rollup objects never pay for it.
  private batches?: Promise<LoadedQueue>
  private loadQueue() {
    return (this.batches ??= Promise.all([
      import('../infrastructure/storage/batchRunner.ts'),
      import('../infrastructure/storage/queueTools.ts'),
    ]).then(([queue, tools]) => ({
      ...queue,
      ...tools,
      runner: queue.createBatchRunner(
        this.ctx.storage,
        this.env.ONBOARDING_SESSION_KEY,
        (run) => this.serialize(run),
        (since) => this.authorized(since),
        async (token, since, verified) =>
          profileReaders(await this.resolveBatch(token, since, verified), this.cache, this.evidence(since), String(since)).fresh,
        (metrics) =>
          this.ctx.waitUntil(
            this.reportMetrics(metrics).catch(() => {
              console.warn('Queue metrics unavailable')
            }),
          ),
      ),
    })))
  }

  protected abstract reportMetrics(metrics: QueueMetrics): Promise<void>

  serialize<T>(run: () => Promise<T>): Promise<T> {
    const task = this.queue.then(run)

    this.queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  getLoot(key: string) {
    return this.ctx.storage.get<LootState>(key)
  }

  async storeLoot(key: string, value: LootState) {
    await this.ctx.storage.transaction(async (tx) => {
      await indexExpiry(tx, key, value, await tx.get<LootState>(key))
      await tx.put(key, value)
    })
  }

  async authorized(since: number) {
    const cutoff = await this.ctx.storage.get<number>('revokedThrough')

    return cutoff === undefined || since > cutoff
  }

  async hasLootHistory() {
    const records = await this.ctx.storage.list<LootState>({ prefix: 'loot:' })

    return [...records.values()].some((record) => record.expiresAt > Date.now())
  }

  async clearPlayerData(disconnect: boolean, signedInAt: number) {
    if (disconnect) this.clearing++
    return this.serialize(async () => {
      if (!(await this.authorized(signedInAt))) return false
      const queue = disconnect ? await this.loadQueue() : undefined

      this.cache.invalidate()

      if (disconnect) {
        this.platforms.clear()
        this.proposals.clear()
        this.accounts.clear()
        queue?.discardDrafts(queue.runner)
        await Promise.all(this.reports)
        await this.forgetUsage()
      }

      const storage = this.ctx.storage

      await storage.transaction(async (tx) => {
        const keys = await tx.list({ prefix: 'loot:' })

        if (keys.size) await tx.delete([...keys.keys()])
        for (const [index, key] of await tx.list<string>({ prefix: 'expiry:' }))
          if (disconnect || key.startsWith('loot:')) await tx.delete(index)

        if (disconnect) {
          await tx.delete('build-preferences:v1')
          await tx.delete('fashion:v1')
          const now = Date.now()

          await tx.put('revokedThrough', now)
          const plans = await tx.list({ prefix: 'plan:' })

          if (plans.size) await tx.delete([...plans.keys()])
          const receipts = await tx.list({ prefix: 'receipt:' })

          if (receipts.size) await tx.delete([...receipts.keys()])

          for (const prefix of ['reserved:', 'evidence:']) {
            const ids = [...(await tx.list({ prefix })).keys()]

            if (ids.length) await tx.delete(ids)
          }

          await queue?.clearQueue(tx)
          await tx.setAlarm(now + cutoffLifetime)
        }
      })
      return true
    }).finally(() => {
      if (disconnect) this.clearing--
    })
  }

  async alarm() {
    await this.serialize(async () => {
      const queueNext = await this.loadQueue().then((queue) => queue.tickQueue(queue.runner))
      const now = Date.now()
      const expired: string[] = []
      let next = Math.min(queueNext, await collectExpired(this.ctx.storage, now))
      const reviewExpires = await this.ctx.storage.get<number>('reviewExpires')

      if (reviewExpires !== undefined) {
        if (reviewExpires <= now) expired.push('review', 'reviewExpires')
        else next = Math.min(next, reviewExpires)
      }

      const cutoff = await this.ctx.storage.get<number>('revokedThrough')

      if (cutoff !== undefined) {
        if (cutoff + cutoffLifetime <= now) expired.push('revokedThrough')
        else next = Math.min(next, cutoff + cutoffLifetime)
      }

      if (expired.length) await this.ctx.storage.delete(expired)
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next)
    })
  }

  async serveMcp(request: Request, grant: McpGrant) {
    const accessToken = 'accessToken' in grant.credential ? grant.credential.accessToken : undefined
    const review = 'review' in grant.credential ? grant.credential.review : null

    if (Boolean(accessToken) === Boolean(review)) return new Response('Unauthorized', { status: HTTP_UNAUTHORIZED })
    const { canWrite, authorizedAt: since } = grant

    if (!(await this.authorized(since))) return new Response('Connection revoked', { status: HTTP_UNAUTHORIZED })
    const expires = since + grantLifetimeSeconds * SECOND_MS

    if (review && !(await this.ctx.storage.get('reviewExpires'))) {
      await this.ctx.storage.transaction(async (tx) => {
        await tx.put('reviewExpires', expires)
        await tx.setAlarm(expires)
      })
    }

    const base = review
      ? new ReviewClient(this.ctx.storage, since, review === 'full', canWrite)
      : new LiveBungieClient(this.env.BUNGIE_API_KEY, accessToken!, this.definitions, this.knownAccount(since))

    const { fresh: client, browse } = profileReaders(base, this.cache, this.evidence(since), JSON.stringify([review, since, canWrite]))
    const queue = await this.loadQueue()
    const { createDestinyMcp } = await import('../interfaces/mcp/tools.ts')
    const plans = queue.planStore(queue.runner, since)

    const services: ToolContext = {
      ...plans,
      previews: queue.previewStore(queue.runner, since),
      proposals: this.proposals.forGrant(since),
      readLooks: () => this.ctx.storage.get('fashion:v1'),
      saveLooks: async (looks) => {
        if (looks.length) await this.ctx.storage.put('fashion:v1', looks)
        else await this.ctx.storage.delete('fashion:v1')
      },
      readPreferences: () => this.ctx.storage.get('build-preferences:v1'),
      savePreferences: async (value) => {
        if (value) await this.ctx.storage.put('build-preferences:v1', value)
        else await this.ctx.storage.delete('build-preferences:v1')
      },
      batch: queue.queueTools(queue.runner, since, client, grant.batchToken, canWrite),
      storePlan: async (id, value) => {
        if (!canWrite) throw new Refusal('PERMISSION_REQUIRED', 'Gear permission required.')
        await plans.storePlan(id, value)
      },
      getLoot: (key) => this.getLoot(key),
      storeLoot: (key, value) => this.storeLoot(key, review ? { ...value, expiresAt: Math.min(value.expiresAt, expires) } : value),
      // Recheck queued operations after any intervening account deletion.
      serialize: (run) =>
        this.serialize(async () => {
          if (!(await this.authorized(since))) throw new Error('Connection revoked.')
          return run()
        }),
    }

    return handleMcp(request, services.batch, canWrite, Boolean(review), async (message, native, source) => {
      const start = Date.now()
      const tool = !review && source?.method === 'tools/call' ? toolName(source.params?.name) : undefined

      const clientName = platform(
        clientHint(source?.params?._meta),
        source?.params?.clientInfo?.name,
        this.platforms.get(since),
        grant.client,
        request.headers.get('User-Agent'),
      )

      const track = (response?: Response) => {
        if (!tool) return
        const fields = { tool, platform: clientName, country: country(grant.country), ms: Date.now() - start }

        this.ctx.waitUntil(
          (async () => {
            const failed = response ? await toolFailed(response.clone()) : true

            await this.report({ ...fields, failed }, since)
          })().catch(() => console.warn('Usage report unavailable')),
        )
      }

      const server = createDestinyMcp(client, canWrite, services, this.env.MCP_RESOURCE, Boolean(review), native, browse)
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })

      try {
        await server.connect(transport)
        const response = await transport.handleRequest(message)

        if (!review && source?.method === 'initialize' && response.ok && clientName !== 'Unknown') {
          if (this.platforms.size >= MAX_PLATFORMS) this.platforms.clear()
          this.platforms.set(since, clientName)
        }

        track(response)
        return response
      } catch (error) {
        track()
        throw error
      } finally {
        await server.close()
      }
    })
  }
}
