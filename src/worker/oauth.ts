import {
  OAuthError,
  OAuthProvider,
  type OAuthProviderOptions,
  type OAuthResourceContext,
  type TokenExchangeCallbackOptions,
  insufficientScope,
} from '@cloudflare/workers-oauth-provider'

import { HTTP_FORBIDDEN, HTTP_METHOD_NOT_ALLOWED, HTTP_SERVICE_UNAVAILABLE, HTTP_UNAUTHORIZED } from '../shared/http.ts'
import { country, platform } from '../application/usage/calls.ts'
import { type BungieGrant, BungieGrantExpired, exchangeBungieToken } from '../infrastructure/bungie/bungie.ts'
import { type AccessProps, type Env, read, validReviewGrant, write } from './env.ts'
import { type McpGrant, grantLifetimeSeconds } from './player-base.ts'
import { browse } from './routes.ts'

async function refreshGrant(options: TokenExchangeCallbackOptions<Env>) {
  const props = options.props as AccessProps
  if (props.review) {
    if (!validReviewGrant(options.env, options.userId, props))
      throw new OAuthError('invalid_grant', { description: 'Review access expired.' })
    return { newProps: props, accessTokenProps: props, accessTokenTTL: 1800 }
  }
  let grant = options.props as BungieGrant
  const authorizedAt = (options.props as AccessProps).authorizedAt ?? 0
  if (!(await options.env.PLAYER_STATE.getByName(options.userId).authorized(authorizedAt))) {
    throw new OAuthError('invalid_grant', { description: 'Screeb access was revoked.' })
  }
  if (grant.accessExpiresAt - Date.now() < 120_000) {
    try {
      const updated = await exchangeBungieToken(options.env, { grant_type: 'refresh_token', refresh_token: grant.refreshToken })
      if (updated.membershipId !== grant.membershipId) throw new BungieGrantExpired()
      grant = updated
    } catch (error) {
      if (error instanceof BungieGrantExpired) {
        throw new OAuthError('invalid_grant', { description: 'Bungie access expired. Reconnect your account.' })
      }
      throw new OAuthError('temporarily_unavailable', {
        description: 'Bungie is unavailable. Try again shortly.',
        statusCode: HTTP_SERVICE_UNAVAILABLE,
      })
    }
  }
  const ttl = Math.min(1800, Math.floor((grant.accessExpiresAt - Date.now()) / 1000) - 60)
  if (ttl < 60)
    throw new OAuthError('temporarily_unavailable', {
      description: 'Bungie issued an access token with too little time remaining.',
      statusCode: HTTP_SERVICE_UNAVAILABLE,
    })
  return {
    newProps: { ...grant, client: props.client, authorizedAt },
    accessTokenProps: { accessToken: grant.accessToken, client: props.client, authorizedAt } satisfies AccessProps,
    accessTokenTTL: ttl,
  }
}

async function serveMcp(request: Request, env: Env, ctx: ExecutionContext) {
  const context = ctx as OAuthResourceContext<AccessProps>
  const scopes = context.auth.scope
  if (!scopes.includes(read)) return insufficientScope(context.auth, [read])
  if (request.method !== 'POST') return new Response('Method not allowed', { status: HTTP_METHOD_NOT_ALLOWED, headers: { Allow: 'POST' } })
  const origin = request.headers.get('Origin')
  if (origin && origin !== new URL(env.MCP_RESOURCE).origin) return new Response('Origin not allowed', { status: HTTP_FORBIDDEN })
  if (!context.auth.userId) return new Response('Invalid account grant', { status: HTTP_UNAUTHORIZED })
  const props = context.props
  let credential: McpGrant['credential']
  if (props.review) {
    if (!validReviewGrant(env, context.auth.userId, props)) return new Response('Review expired', { status: HTTP_UNAUTHORIZED })
    credential = { review: props.fullSlots ? 'full' : 'standard' }
  } else {
    if (context.auth.userId.startsWith('review-') || !props.accessToken) return new Response('Invalid grant', { status: HTTP_UNAUTHORIZED })
    credential = { accessToken: props.accessToken }
  }
  const canWrite = scopes.includes(write)
  const grant: McpGrant = {
    credential,
    canWrite,
    authorizedAt: props.authorizedAt ?? 0,
    batchToken: canWrite ? context.auth.token : '',
    client: props.review ? 'Unknown' : platform(props.client),
    country: country(request.cf?.country),
  }
  // The player object needs the MCP message, not the caller's credentials.
  const headers = new Headers(request.headers)
  headers.delete('Authorization')
  headers.delete('Cookie')
  return env.PLAYER_STATE.getByName(context.auth.userId).serveMcp(new Request(request, { headers }), grant)
}

export function providerOptions(env: Env): OAuthProviderOptions<Env> {
  return {
    apiRoute: env.MCP_RESOURCE,
    apiHandler: { fetch: serveMcp },
    defaultHandler: { fetch: browse },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: env.MCP_RESOURCE, resource_name: 'Emotional Support Screeb' },
    scopesSupported: [read, write],
    requiredScopes: [read],
    refreshTokenTTL: grantLifetimeSeconds,
    tokenExchangeCallback: refreshGrant,
  }
}

export function provider(env: Env) {
  return new OAuthProvider<Env>(providerOptions(env))
}
