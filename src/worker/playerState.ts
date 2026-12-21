import { getOAuthApi } from '@cloudflare/workers-oauth-provider'

import { SECOND_MS } from '../shared/time.ts'
import { Refusal } from '../shared/refusal.ts'
import type { QueueMetrics } from '../application/queue/metrics.ts'
import type { UsageCall } from '../application/usage/calls.ts'
import { LiveBungieClient } from '../infrastructure/bungie/bungie.ts'
import { ReviewClient } from '../infrastructure/bungie/reviewClient.ts'
import { publish, record, rollupName } from '../infrastructure/storage/metrics.ts'
import { expireUsage, forgetPlayer, playerKey, recordCall, usageName, usageReport } from '../infrastructure/storage/usage.ts'
import { type AccessProps, type Env, read, validReviewGrant, write } from './env.ts'
import { providerOptions } from './oauth.ts'
import { PlayerBase } from './playerBase.ts'

const MIN_TOKEN_LIFE_MS = 15_000

// One class serves three roles, told apart by object name: a player, the usage ledger and the queue rollup.
export class PlayerState extends PlayerBase<Env> {
  private usageActor() {
    return playerKey(this.env.ONBOARDING_SESSION_KEY, this.ctx.id.toString())
  }

  protected async reportCall(call: UsageCall) {
    await this.env.PLAYER_STATE.getByName(usageName).addUsage(this.usageActor(), call)
  }

  protected async forgetUsage() {
    await this.env.PLAYER_STATE.getByName(usageName).deleteUsage(this.usageActor())
  }

  private checkUsage() {
    if (!this.env.PLAYER_STATE.idFromName(usageName).equals(this.ctx.id)) throw Error('Invalid usage object')
  }

  async addUsage(actor: string, call: UsageCall) {
    this.checkUsage()
    await this.serialize(() => recordCall(this.ctx.storage, actor, call, Date.now()))
  }

  async deleteUsage(actor: string) {
    this.checkUsage()
    await this.serialize(async () => forgetPlayer(this.ctx.storage, actor))
  }

  async getUsage(days: number) {
    this.checkUsage()
    return this.serialize(async () => usageReport(this.ctx.storage, this.env.ONBOARDING_SESSION_KEY, days, Date.now()))
  }

  protected async reportMetrics(metrics: QueueMetrics) {
    await this.env.PLAYER_STATE.getByName(rollupName).recordMetrics(metrics)
  }

  async recordMetrics(metrics: QueueMetrics) {
    if (!this.env.PLAYER_STATE.idFromName(rollupName).equals(this.ctx.id)) throw Error('Invalid rollup')
    await this.serialize(() => record(this.ctx.storage, metrics, Date.now()))
  }

  override async alarm() {
    if (this.env.PLAYER_STATE.idFromName(usageName).equals(this.ctx.id))
      return this.serialize(() => expireUsage(this.ctx.storage, Date.now()))
    if (this.env.PLAYER_STATE.idFromName(rollupName).equals(this.ctx.id))
      return this.serialize(() => publish(this.ctx.storage, this.env.OAUTH_KV, Date.now()))
    return super.alarm()
  }

  protected async resolveBatch(token: string, since: number, verified?: (grantId: string, expiresAt: number) => void) {
    const auth = await getOAuthApi(providerOptions(this.env), this.env).unwrapToken<AccessProps>(token)

    if (
      !auth ||
      !auth.scope.includes(write) ||
      !auth.scope.includes(read) ||
      ![auth.audience].flat().includes(this.env.MCP_RESOURCE) ||
      auth.expiresAt * SECOND_MS < Date.now() + MIN_TOKEN_LIFE_MS ||
      !this.env.PLAYER_STATE.idFromName(auth.userId).equals(this.ctx.id) ||
      auth.grant.props.authorizedAt !== since ||
      !(await this.authorized(since))
    )
      throw new Error('Invalid batch authorization.')
    verified?.(auth.grantId, auth.expiresAt)
    const props = auth.grant.props

    if (props.review) {
      if (!validReviewGrant(this.env, auth.userId, props)) throw new Refusal('STALE_REVISION', 'Review expired.')
      return new ReviewClient(this.ctx.storage, since, props.fullSlots, true)
    }

    if (auth.userId.startsWith('review-') || !props.accessToken) throw new Error('Invalid account.')
    return new LiveBungieClient(this.env.BUNGIE_API_KEY, props.accessToken, this.definitions)
  }
}
