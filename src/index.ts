import {
  AuthorizationError, OAuthError, OAuthProvider, authorizationErrorRedirect, insufficientScope,
  type OAuthHelpers, type OAuthResourceContext, type TokenExchangeCallbackOptions,
} from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { BungieClient, BungieGrantExpired, exchangeBungieToken, type BungieGrant, type BungieSecrets } from './bungie.ts';
import { createDestinyMcp } from './tools.ts';

interface Env extends BungieSecrets {
  MCP_RESOURCE: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
}

interface AccessProps { accessToken: string }

const callback = '/auth/bungie/callback';
const read = 'destiny.read';
const write = 'destiny.write';

function escapeHtml(value: string) {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (character) => escapes[character]);
}

function page(body: string, incomingHeaders?: Headers, status = 200, consentRedirect?: URL) {
  const headers = new Headers(incomingHeaders);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  const formTargets = consentRedirect ? ` https://www.bungie.net ${consentRedirect.origin}` : '';
  headers.set('Content-Security-Policy', `default-src 'none'; frame-ancestors 'none'; form-action 'self'${formTargets}; base-uri 'none'`);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Emotional Support Screeb</title><main><h1>Emotional Support Screeb</h1>${body}</main></html>`,
  { headers, status });
}

function redirect(location: string, headers: Headers) {
  headers.set('Location', location);
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(null, { status: 303, headers });
}

function ready(env: Env) {
  return Boolean(env.BUNGIE_API_KEY && env.BUNGIE_CLIENT_ID && env.BUNGIE_CLIENT_SECRET);
}

async function authorize(request: Request, env: Env) {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  const callbackUrl = new URL(callback, env.MCP_RESOURCE).href;
  if (request.method === 'GET' && url.pathname === '/') {
    return page(`<p>Destiny 2 recommendations, gear and in-game loadouts.</p>
      <p>Add <code>${escapeHtml(env.MCP_RESOURCE)}</code> to your MCP client, then sign in with Bungie.</p>
      ${ready(env) ? '' : '<p>Bungie sign-in setup is pending.</p>'}
      <p><a href="/privacy">Account access and privacy</a></p>`);
  }
  if (request.method === 'GET' && url.pathname === '/privacy') {
    return page(`<p>The server accesses the Destiny account you authorize on Bungie.
      Each MCP client must be approved separately. Gear and loadout actions require a separate permission in that approval.</p>
      <p>Cloudflare stores the grant and Bungie tokens encrypted to maintain the connection.
      Authorized Destiny data is sent to the MCP client when it requests it.</p>
      <p>To disconnect, remove the server from the MCP client and revoke Emotional Support Screeb under
      Authorized Applications in your Bungie.net account settings. Active access tokens can last up to 30 minutes.</p>`);
  }
  if (url.pathname !== '/authorize' && url.pathname !== callback) return new Response('Not found', { status: 404 });
  if (!ready(env)) return page('<p>Bungie sign-in setup is pending.</p>', undefined, 503);

  try {
    if (request.method === 'GET' && url.pathname === '/authorize') {
      const original = await oauth.parseAuthRequest(request);
      const client = await oauth.lookupClient(original.clientId);
      const consent = await oauth.beginConsent(original);
      return page(`<p><strong>${escapeHtml(client?.clientName ?? 'MCP client')}</strong> wants to connect to your Destiny 2 account.</p>
        <p>Read access includes characters, inventory, progression and loadouts. You’ll sign in on Bungie.net.</p>
        <form method="post" action="/authorize">
          <input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
          <p><label><input type="checkbox" name="allowGear"> Allow this client to move or equip gear and save loadouts</label></p>
          <button type="submit" name="decision" value="approve">Continue to Bungie</button>
          <button type="submit" name="decision" value="deny">Deny</button>
        </form><p><a href="/privacy">Account access and privacy</a></p>`, consent.headers, 200, new URL(original.redirectUri));
    }
    if (request.method === 'POST' && url.pathname === '/authorize') {
      const body = await request.formData();
      const handle = body.get('handle');
      if (typeof handle !== 'string') return page('<p>Start again from your MCP client.</p>', undefined, 400);
      if (body.get('decision') === 'deny') {
        const denied = await oauth.denyConsent(request, handle);
        return redirect(denied.redirectTo, denied.headers);
      }
      if (body.get('decision') !== 'approve') return page('<p>Choose whether to continue.</p>', undefined, 400);
      const scopes = body.has('allowGear') ? [read, write] : [read];
      const approved = await oauth.approveConsent(request, handle, { scope: scopes });
      const upstream = await oauth.beginUpstream(approved.request, { data: scopes, headers: approved.headers });
      const bungie = new URL('https://www.bungie.net/en/oauth/authorize');
      bungie.search = new URLSearchParams({ client_id: env.BUNGIE_CLIENT_ID, response_type: 'code',
        state: upstream.state, redirect_uri: callbackUrl }).toString();
      return redirect(bungie.href, upstream.headers);
    }
    if (request.method === 'GET' && url.pathname === callback) {
      const upstream = await oauth.finishUpstream<string[]>(request);
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) {
        return redirect(authorizationErrorRedirect(upstream.request, 'access_denied'), upstream.headers);
      }
      const grant = await exchangeBungieToken(env, { grant_type: 'authorization_code', code, redirect_uri: callbackUrl });
      const completed = await oauth.completeAuthorization({ request: upstream.request, userId: grant.membershipId,
        metadata: {}, scope: upstream.data, props: grant });
      return redirect(completed.redirectTo, upstream.headers);
    }
    return new Response('Method not allowed', { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo, new Headers());
    const known = error instanceof AuthorizationError || error instanceof BungieGrantExpired;
    return page('<p>Sign-in could not be completed. Start again from your MCP client.</p>', undefined, known ? 400 : 503);
  }
}

async function refreshGrant(options: TokenExchangeCallbackOptions<Env>) {
  let grant = options.props as BungieGrant;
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
  return { newProps: grant, accessTokenProps: { accessToken: grant.accessToken } satisfies AccessProps,
    accessTokenTTL: ttl };
}

async function serveMcp(request: Request, env: Env, ctx: ExecutionContext) {
  const context = ctx as OAuthResourceContext<AccessProps>;
  const scopes = context.auth.scope;
  if (!scopes.includes(read)) return insufficientScope(context.auth, [read]);
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(env.MCP_RESOURCE).origin) return new Response('Origin not allowed', { status: 403 });
  const server = createDestinyMcp(new BungieClient(env.BUNGIE_API_KEY, context.props.accessToken), scopes.includes(write));
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

function provider(env: Env) {
  return new OAuthProvider<Env>({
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
    tokenExchangeCallback: refreshGrant,
  });
}

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).origin !== new URL(env.MCP_RESOURCE).origin) return new Response('Not found', { status: 404 });
    return provider(env).fetch(request, env, ctx);
  },
  async scheduled(_event, env) {
    await provider(env).purgeExpiredData(env);
  },
} satisfies ExportedHandler<Env>;
