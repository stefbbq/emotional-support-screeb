import {
  OAuthError, OAuthProvider, insufficientScope,
  type OAuthProviderOptions, type OAuthResourceContext, type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider';
import { country, platform } from '../application/usage/calls.ts';
import { BungieGrantExpired, exchangeBungieToken, type BungieGrant } from '../infrastructure/bungie/bungie.ts';
import { read, validReviewGrant, write, type AccessProps, type Env } from './env.ts';
import { grantLifetimeSeconds } from './player-base.ts';
import { browse } from './routes.ts';

async function refreshGrant(options: TokenExchangeCallbackOptions<Env>) {
  const props = options.props as AccessProps;
  if (props.review) {
    if (!validReviewGrant(options.env, options.userId, props)) throw new OAuthError('invalid_grant', { description: 'Review access expired.' });
    return { newProps: props, accessTokenProps: props, accessTokenTTL: 1800 };
  }
  let grant = options.props as BungieGrant;
  const authorizedAt = (options.props as AccessProps).authorizedAt ?? 0;
  if (!await options.env.PLAYER_STATE.getByName(options.userId).authorized(authorizedAt)) {
    throw new OAuthError('invalid_grant', { description: 'Screeb access was revoked.' });
  }
  if (grant.accessExpiresAt - Date.now() < 120_000) {
    try {
      const updated = await exchangeBungieToken(options.env, { grant_type: 'refresh_token', refresh_token: grant.refreshToken });
      if (updated.membershipId !== grant.membershipId) throw new BungieGrantExpired();
      grant = updated;
    } catch (error) {
      if (error instanceof BungieGrantExpired) {
        throw new OAuthError('invalid_grant', { description: 'Bungie access expired. Reconnect your account.' });
      }
      throw new OAuthError('temporarily_unavailable', { description: 'Bungie is unavailable. Try again shortly.', statusCode: 503 });
    }
  }
  const ttl = Math.min(1800, Math.floor((grant.accessExpiresAt - Date.now()) / 1000) - 60);
  if (ttl < 60) throw new OAuthError('temporarily_unavailable', { description: 'Bungie issued an access token with too little time remaining.', statusCode: 503 });
  return { newProps: { ...grant, client:props.client, authorizedAt }, accessTokenProps: { accessToken: grant.accessToken, client:props.client, authorizedAt } satisfies AccessProps,
    accessTokenTTL: ttl };
}

// The player object trusts these headers, so every one a caller could forge is removed before the verified grant is written.
async function serveMcp(request: Request, env: Env, ctx: ExecutionContext) {
  const context = ctx as OAuthResourceContext<AccessProps>;
  const scopes = context.auth.scope;
  if (!scopes.includes(read)) return insufficientScope(context.auth, [read]);
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(env.MCP_RESOURCE).origin) return new Response('Origin not allowed', { status: 403 });
  if (!context.auth.userId) return new Response('Invalid account grant', { status: 401 });
  const headers = new Headers(request.headers);
  headers.delete('Authorization');
  headers.delete('Cookie');
  headers.delete('x-screeb-bungie-token');
  headers.delete('x-screeb-review');
  headers.delete('x-screeb-batch-access');
  if (scopes.includes(write)) headers.set('x-screeb-batch-access', context.auth.token);
  if (context.props.review) {
    if (!validReviewGrant(env, context.auth.userId, context.props)) return new Response('Review expired', { status: 401 });
    headers.set('x-screeb-review', context.props.fullSlots ? 'full' : 'standard');
  } else {
    if (context.auth.userId.startsWith('review-') || !context.props.accessToken) return new Response('Invalid grant', { status: 401 });
    headers.set('x-screeb-bungie-token', context.props.accessToken);
  }
  headers.set('x-screeb-client',context.props.review ? 'Unknown' : platform(context.props.client));
  headers.set('x-screeb-country',country(request.cf?.country));
  headers.set('x-screeb-authorized-at', String(context.props.authorizedAt ?? 0));
  headers.set('x-screeb-write', scopes.includes(write) ? '1' : '0');
  return env.PLAYER_STATE.getByName(context.auth.userId).fetch(new Request(request, { headers }));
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
  };
}

export function provider(env: Env) { return new OAuthProvider<Env>(providerOptions(env)); }
