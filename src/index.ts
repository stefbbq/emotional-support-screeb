import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import {
  AuthorizationError, OAuthError, OAuthProvider, authorizationErrorRedirect, insufficientScope,
  getOAuthApi, type OAuthHelpers, type OAuthProviderOptions, type OAuthResourceContext, type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider';
import { BungieGrantExpired, exchangeBungieToken, LiveBungieClient, type BungieGrant } from './infrastructure/bungie/bungie.ts';
import { ReviewClient } from './infrastructure/bungie/review-client.ts';
import {
  beginSiteSignIn, bungieAuthorizeUrl, bungieCallback, clearSiteAccount, finishSiteSignIn,
  isSiteSignIn, readSiteAccount, type OnboardingEnv,
} from './interfaces/http/onboarding.ts';
import { accountPage, consentPage, landingPage, noticePage, privacyPage, reviewPage, setupPage, supportPage, termsPage } from './interfaces/http/site.ts';
import { grantLifetimeSeconds, PlayerBase } from './infrastructure/cloudflare/player-state.ts';

import type { QueueMetrics } from './application/queue/metrics.ts';
import { platform, country, type UsageCall } from './interfaces/mcp/usage.ts';
import { usageName, playerKey, recordCall, expireUsage, forgetPlayer, usageReport } from './infrastructure/storage/usage.ts';
import { dashboardData } from './interfaces/http/dashboard.ts';
import { record, publish, rollupName } from './infrastructure/storage/metrics.ts';

export class PlayerState extends PlayerBase<Env> {
  private usageActor() {
    return playerKey(this.env.ONBOARDING_SESSION_KEY,this.ctx.id.toString());
  }

  protected async reportCall(call:UsageCall,since:number) {
    await this.serialize(async()=>{
      if (await this.authorized(since))
        await this.env.PLAYER_STATE.getByName(usageName).addUsage(this.usageActor(),call);
    });
  }

  protected async forgetUsage() {
    await this.env.PLAYER_STATE.getByName(usageName).deleteUsage(this.usageActor());
  }

  private checkUsage() {
    if (!this.env.PLAYER_STATE.idFromName(usageName).equals(this.ctx.id)) throw Error('Invalid usage object');
  }

  async addUsage(actor:string,call:UsageCall) {
    this.checkUsage();
    await this.serialize(()=>recordCall(this.ctx.storage,actor,call,Date.now()));
  }

  async deleteUsage(actor:string) {
    this.checkUsage();
    await this.serialize(async()=>forgetPlayer(this.ctx.storage,actor));
  }

  async getUsage(days:number) {
    this.checkUsage();
    return this.serialize(async()=>usageReport(this.ctx.storage,this.env.ONBOARDING_SESSION_KEY,days,Date.now()));
  }

  protected async reportMetrics(metrics:QueueMetrics) {
    await this.env.PLAYER_STATE.getByName(rollupName).recordMetrics(metrics);
  }

  async recordMetrics(metrics:QueueMetrics) {
    if (!this.env.PLAYER_STATE.idFromName(rollupName).equals(this.ctx.id)) throw Error('Invalid rollup');
    await this.serialize(()=>record(this.ctx.storage,metrics,Date.now()));
  }

  override async alarm() {
    if (this.env.PLAYER_STATE.idFromName(usageName).equals(this.ctx.id))
      return this.serialize(()=>expireUsage(this.ctx.storage,Date.now()));
    if (this.env.PLAYER_STATE.idFromName(rollupName).equals(this.ctx.id))
      return this.serialize(()=>publish(this.ctx.storage,this.env.OAUTH_KV,Date.now()));
    return super.alarm();
  }

  protected async resolveBatch(token: string, since: number, verified?:(grantId:string, expiresAt:number)=>void) {
    const auth = await getOAuthApi(providerOptions(this.env), this.env).unwrapToken<AccessProps>(token);
    if (!auth || !auth.scope.includes(write) || !auth.scope.includes(read) ||
        ![auth.audience].flat().includes(this.env.MCP_RESOURCE) || auth.expiresAt * 1000 < Date.now() + 15000 ||
        !this.env.PLAYER_STATE.idFromName(auth.userId).equals(this.ctx.id) ||
        auth.grant.props.authorizedAt !== since || !await this.authorized(since)) throw new Error('Invalid batch authorization.');
    verified?.(auth.grantId,auth.expiresAt);
    const props = auth.grant.props;
    if (props.review) {
      if (!validReviewGrant(this.env, auth.userId, props)) throw new Error('Review expired.');
      return new ReviewClient(this.ctx.storage, since, props.fullSlots, true);
    }
    if (auth.userId.startsWith('review-') || !props.accessToken) throw new Error('Invalid account.');
    return new LiveBungieClient(this.env.BUNGIE_API_KEY, props.accessToken, this.definitions);
  }
}

interface Env extends OnboardingEnv {
  GOOGLE_CONNECTED_APPS_TOKEN?: string;
  OPENAI_APPS_CHALLENGE?: string;
  REVIEW_PASSWORD_SHA256?: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PLAYER_STATE: DurableObjectNamespace<PlayerState>;
}

interface ReviewGrant { review: true; revision: string; fullSlots: boolean; authorizedAt: number }
type AccessProps = ReviewGrant | { review?: false; accessToken: string; client?:string; authorizedAt?: number };

function reviewEnabled(env: Env) {
  return /^[a-f0-9]{64}$/.test(env.REVIEW_PASSWORD_SHA256 ?? '');
}

async function reviewLogin(body: FormData, env: Env) {
  const password = body.get('password');
  if (!reviewEnabled(env) || body.get('username') !== 'reviewer' || typeof password !== 'string' ||
      password.length !== 43) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  return timingSafeEqual(new Uint8Array(digest), Buffer.from(env.REVIEW_PASSWORD_SHA256!, 'hex'));
}

function validReviewGrant(env: Env, userId: string, grant: ReviewGrant) {
  return userId.startsWith('review-') && reviewEnabled(env) && grant.revision === env.REVIEW_PASSWORD_SHA256 &&
    grant.authorizedAt + grantLifetimeSeconds * 1000 > Date.now();
}

const read = 'destiny.read';
const write = 'destiny.write';

function redirect(location: string, headers = new Headers()) {
  headers.set('Location', location);
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(null, { status: 303, headers });
}

function ready(env: Env) {
  return Boolean(env.BUNGIE_API_KEY && env.BUNGIE_CLIENT_ID && env.BUNGIE_CLIENT_SECRET);
}

async function manageData(request: Request, env: Env) {
  const account = await readSiteAccount(request, env);
  if (!account) return redirect('/');
  const player = env.PLAYER_STATE.getByName(account.userId);
  if (request.method === 'GET') {
    if (!await player.authorized(account.signedInAt)) return redirect('/', clearSiteAccount());
    return accountPage(account, await player.hasLootHistory());
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (request.headers.get('Origin') !== new URL(env.MCP_RESOURCE).origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const action = form.get('action');
  if (form.get('nonce') !== account.nonce || form.get('confirm') !== action || (action !== 'loot' && action !== 'all')) {
    return new Response('Confirmation required', { status: 403 });
  }
  const disconnect = action === 'all';
  // Snapshot the grants first, so a new sign-in after deletion survives cleanup.
  const ids: string[] = [];
  if (disconnect) {
    let cursor: string | undefined;
    do {
      const grants = await env.OAUTH_PROVIDER.listUserGrants(account.userId, { cursor });
      ids.push(...grants.items.map(grant => grant.id));
      cursor = grants.cursor;
    } while (cursor);
  }
  if (!await player.clearPlayerData(disconnect, account.signedInAt)) return redirect('/', clearSiteAccount());
  if (!disconnect) return redirect('/account');
  for (const id of ids) await env.OAUTH_PROVIDER.revokeGrant(id, account.userId);
  return noticePage('Screeb data deleted', 'Your loot history and usage counts were cleared and Screeb connections were revoked. Remove Screeb from your assistants and revoke it under Authorized Applications on Bungie.net. Your Destiny gear and loadouts are unchanged.', 200,
    { headers: clearSiteAccount() });
}

async function authorize(request: Request, env: Env) {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  const callbackUrl = new URL(bungieCallback, env.MCP_RESOURCE).href;
  const siteReady = ready(env) && Boolean(env.ONBOARDING_SESSION_KEY);
  if (url.pathname === '/api/queue-reports' || url.pathname === '/api/usage') {
    return dashboardData(request, env, account => env.PLAYER_STATE.getByName(account.userId).authorized(account.signedInAt),
      days => env.PLAYER_STATE.getByName(usageName).getUsage(days));
  }
  if (request.method === 'GET' && url.pathname === '/') {
    return landingPage(Boolean(await readSiteAccount(request, env)), siteReady);
  }
  if (request.method === 'GET' && url.pathname === '/privacy') return privacyPage();
  if (request.method === 'GET' && url.pathname === '/support') return supportPage(env.MCP_RESOURCE);
  if (request.method === 'GET' && url.pathname === '/terms') return termsPage();
  if (request.method === 'GET' && url.pathname === '/review' && reviewEnabled(env)) return reviewPage(env.MCP_RESOURCE);
  if (request.method === 'GET' && url.pathname === '/.well-known/google-connected-apps' && env.GOOGLE_CONNECTED_APPS_TOKEN) {
    return Response.json({ verification_tokens: [env.GOOGLE_CONNECTED_APPS_TOKEN] });
  }
  if (request.method === 'GET' && url.pathname === '/.well-known/openai-apps-challenge' && env.OPENAI_APPS_CHALLENGE) {
    return new Response(env.OPENAI_APPS_CHALLENGE, { headers: { 'Content-Type': 'text/plain' } });
  }
  if (request.method === 'GET' && url.pathname === '/setup') {
    const account = await readSiteAccount(request, env);
    return account ? setupPage(account.name, env.MCP_RESOURCE) : redirect('/');
  }
  if (request.method === 'POST' && url.pathname === '/signout') {
    if (request.headers.get('Origin') !== url.origin) return new Response('Origin not allowed', { status: 403 });
    return redirect('/', clearSiteAccount());
  }

  try {
    if (url.pathname === '/account') return await manageData(request, env);
    if (request.method === 'GET' && url.pathname === '/signin') {
      if (!siteReady) return noticePage('Sign-in unavailable', 'Bungie sign-in is being configured.', 503);
      const signIn = await beginSiteSignIn(env, url.searchParams.get('next') === 'dashboard');
      return redirect(signIn.url, signIn.headers);
    }
    if (request.method === 'GET' && url.pathname === bungieCallback && isSiteSignIn(url)) {
      const signIn = await finishSiteSignIn(request, url, env);
      if (signIn.status === 'signed-in') return redirect(signIn.dashboard ? '/dashboard/' : '/setup', signIn.headers);
      if (signIn.status === 'cancelled') return noticePage('Sign-in canceled', 'You can restart Bungie sign-in when you’re ready.', 400,
        { headers: signIn.headers, siteSignIn: true });
      return noticePage('Sign-in expired', 'Start again in the same browser to complete your Bungie sign-in.', 400, { siteSignIn: true });
    }

    if (url.pathname !== '/authorize' && url.pathname !== bungieCallback) return new Response('Not found', { status: 404 });
    if (!ready(env) && !reviewEnabled(env)) return noticePage('Sign-in unavailable', 'Bungie sign-in is being configured.', 503);
    if (request.method === 'GET' && url.pathname === '/authorize') {
      const original = await oauth.parseAuthRequest(request);
      const client = await oauth.lookupClient(original.clientId);
      const consent = await oauth.beginConsent(original);
      return consentPage(client?.clientName ?? 'MCP client', consent.handle, consent.headers, new URL(original.redirectUri),
        reviewEnabled(env), ready(env));
    }
    if (request.method === 'POST' && url.pathname === '/authorize') {
      const body = await request.formData();
      const handle = body.get('handle');
      if (typeof handle !== 'string') return noticePage('Approval expired', 'Start again from your MCP client.', 400);
      if (body.get('decision') === 'deny') {
        const denied = await oauth.denyConsent(request, handle);
        return redirect(denied.redirectTo, denied.headers);
      }
      const review = body.get('decision') === 'review';
      if (!review && body.get('decision') !== 'approve') return noticePage('Choose whether to continue', 'Return to your MCP client to start again.', 400);
      if (!review && !ready(env)) return noticePage('Sign-in unavailable', 'Bungie sign-in is being configured.', 503);
      if (review && (request.headers.get('Origin') !== url.origin || !await reviewLogin(body, env))) {
        return noticePage('Reviewer sign-in failed', 'Restart the connection and check the demo credentials.', 403);
      }
      const scopes = body.has('allowGear') ? [read, write] : [read];
      const approved = await oauth.approveConsent(request, handle, { scope: scopes });
      if (review) {
        const props: ReviewGrant = { review: true, revision: env.REVIEW_PASSWORD_SHA256!,
          fullSlots: body.has('fullSlots'), authorizedAt: Date.now() };
        const completed = await oauth.completeAuthorization({ request: approved.request,
          userId: 'review-' + crypto.randomUUID(), metadata: {}, scope: scopes, props });
        return redirect(completed.redirectTo, approved.headers);
      }
      const upstream = await oauth.beginUpstream(approved.request, { data: scopes, headers: approved.headers });
      return redirect(bungieAuthorizeUrl(env, upstream.state), upstream.headers);
    }
    if (request.method === 'GET' && url.pathname === bungieCallback) {
      const upstream = await oauth.finishUpstream<string[]>(request);
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) {
        return redirect(authorizationErrorRedirect(upstream.request, 'access_denied'), upstream.headers);
      }
      const grant = await exchangeBungieToken(env, { grant_type: 'authorization_code', code, redirect_uri: callbackUrl });
      const client=platform((await oauth.lookupClient(upstream.request.clientId).catch(()=>undefined))?.clientName);
      const completed = await oauth.completeAuthorization({ request: upstream.request, userId: grant.membershipId,
        metadata: {}, scope: upstream.data, props: { ...grant, client, authorizedAt: Date.now() } });
      return redirect(completed.redirectTo, upstream.headers);
    }
    return new Response('Method not allowed', { status: 405 });
  } catch (error) {
    if (url.pathname === '/account') return noticePage('Couldn’t confirm deletion',
      'Some changes may have completed. Sign in again, open Manage Screeb data and retry.', 503, { siteSignIn: true });
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo, new Headers());
    const known = error instanceof AuthorizationError || error instanceof BungieGrantExpired;
    const siteSignIn = url.pathname === '/signin' || isSiteSignIn(url);
    return noticePage('Sign-in interrupted', siteSignIn ? 'Try Bungie sign-in again from this browser.' : 'Start sign-in again from your MCP client.',
      known ? 400 : 503, { siteSignIn });
  }
}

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

function providerOptions(env: Env): OAuthProviderOptions<Env> {
  return {
    apiRoute: env.MCP_RESOURCE,
    apiHandler: { fetch: serveMcp },
    defaultHandler: { fetch: authorize },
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

function provider(env: Env) { return new OAuthProvider<Env>(providerOptions(env)); }

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).origin !== new URL(env.MCP_RESOURCE).origin) return new Response('Not found', { status: 404 });
    return provider(env).fetch(request, env, ctx);
  },
  async scheduled(_event, env) {
    await provider(env).purgeExpiredData(env);
  },
} satisfies ExportedHandler<Env>;
