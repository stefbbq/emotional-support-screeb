import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'

import { SECOND_MS } from '../shared/time.ts'
import type { OnboardingEnv } from '../interfaces/http/onboarding.ts'
import { grantLifetimeSeconds } from './playerBase.ts'
import type { PlayerState } from './playerState.ts'

export type Env = {
  GOOGLE_CONNECTED_APPS_TOKEN?: string
  OPENAI_APPS_CHALLENGE?: string
  REVIEW_PASSWORD_SHA256?: string
  OAUTH_KV: KVNamespace
  OAUTH_PROVIDER: OAuthHelpers
  PLAYER_STATE: DurableObjectNamespace<PlayerState>
} & OnboardingEnv

export type Handler = (request: Request, env: Env, url: URL) => Response | Promise<Response>

export type ReviewGrant = {
  review: true
  revision: string
  fullSlots: boolean
  authorizedAt: number
}
export type AccessProps = ReviewGrant | { review?: false; accessToken: string; client?: string; authorizedAt?: number }

export const read = 'destiny.read'
export const write = 'destiny.write'

export const bungieReady = (env: Env) => {
  return Boolean(env.BUNGIE_API_KEY && env.BUNGIE_CLIENT_ID && env.BUNGIE_CLIENT_SECRET)
}

export const reviewEnabled = (env: Env) => {
  return /^[a-f0-9]{64}$/.test(env.REVIEW_PASSWORD_SHA256 ?? '')
}

export const validReviewGrant = (env: Env, userId: string, grant: ReviewGrant) => {
  return (
    userId.startsWith('review-') &&
    reviewEnabled(env) &&
    grant.revision === env.REVIEW_PASSWORD_SHA256 &&
    grant.authorizedAt + grantLifetimeSeconds * SECOND_MS > Date.now()
  )
}
