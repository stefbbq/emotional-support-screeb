import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const site = 'https://screeb.example';
const resource = `${site}/mcp`;
const callback = 'https://client.example/callback';
const verifier = 'screeb-test-pkce-code-verifier-with-more-than-43-characters';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const cookies = (response) => response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ');
const envelope = (ResponseData) => Response.json({ ErrorCode: 1, Response: ResponseData });

test('the Worker binds clients to their own Bungie account and grants writes only after consent', async () => {
  const writes = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    scriptPath: 'dist/index.js', modules: true, compatibilityDate: '2026-12-09',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'fetch_redirect_error'],
    kvNamespaces: ['OAUTH_KV'],
    bindings: { MCP_RESOURCE: resource, BUNGIE_API_KEY: 'test', BUNGIE_CLIENT_ID: 'test', BUNGIE_CLIENT_SECRET: 'test',
      ONBOARDING_SESSION_KEY: Buffer.alloc(32, 1).toString('base64url') },
    outboundService: async (request) => {
      const url = new URL(request.url);
      assert.equal(url.hostname, 'www.bungie.net');
      if (url.pathname === '/Platform/App/OAuth/token/') {
        const form = new URLSearchParams(await request.text());
        const code = form.get('code');
        assert.ok(code === '100' || code === '200');
        return Response.json({ access_token: `upstream-${code}`, refresh_token: `refresh-${code}`,
          expires_in: 3600, membership_id: code });
      }
      const member = request.headers.get('Authorization')?.split('-').at(-1);
      if (url.pathname === '/Platform/User/GetMembershipsForCurrentUser/') {
        return envelope({ bungieNetUser: { displayName: `Player ${member}` }, destinyMemberships: [
          { membershipId: member, membershipType: 3, displayName: `Player ${member}` },
        ] });
      }
      if (url.pathname === `/Platform/Destiny2/3/Profile/${member}/`) {
        return envelope({ characters: { data: { 300: { characterId: '300', classType: 1 } } },
          characterLoadouts: { data: { 300: { loadouts: [
            { nameHash: 2, colorHash: 3, iconHash: 4, items: [{ itemInstanceId: '400' }] },
          ] } } } });
      }
      if (url.pathname === '/Platform/Destiny2/Actions/Loadouts/SnapshotLoadout/') {
        writes.push({ member, ...await request.json() });
        return envelope(0);
      }
      throw new Error(`Unexpected Bungie request ${url.pathname}`);
    },
  }));

  try {
    const request = (path, init) => worker.dispatchFetch(`${site}${path}`, init);
    const jsonPost = (body, headers = {}) => ({ method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const formPost = (body, headers = {}) => ({ method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(body).toString() });

    const landing = await request('/');
    assert.match(await landing.text(), /Sign in with Bungie/);
    const loggedOutSetup = await request('/setup', { redirect: 'manual' });
    assert.equal(loggedOutSetup.headers.get('Location'), '/');
    const siteSignIn = await request('/signin', { redirect: 'manual' });
    const siteState = new URL(siteSignIn.headers.get('Location')).searchParams.get('state');
    assert.match(siteState, /^site-/);
    const siteReturn = `/auth/bungie/callback?code=100&state=${encodeURIComponent(siteState)}`;
    const unsigned = await request(siteReturn, { redirect: 'manual' });
    assert.equal(unsigned.status, 400);
    const signedIn = await request(siteReturn, { redirect: 'manual', headers: { Cookie: cookies(siteSignIn) } });
    assert.equal(signedIn.headers.get('Location'), '/setup');
    assert.equal(signedIn.headers.get('Referrer-Policy'), 'no-referrer');
    const siteSession = cookies(signedIn);
    assert.match(siteSession, /__Host-screeb-setup=/);
    assert.doesNotMatch(siteSession, /upstream-100|refresh-100|Player 100/);
    const setup = await request('/setup', { headers: { Cookie: siteSession } });
    const setupContent = await setup.text();
    assert.match(setupContent, /Player 100/);
    assert.match(setupContent, /value="https:\/\/screeb\.example\/mcp"/);
    assert.match(setupContent, /Remote HTTP clients/);
    assert.match(setupContent, /Clients that launch a local command \(stdio\)/);
    assert.match(setupContent, /mcp-remote/);
    assert.doesNotMatch(setupContent, /Codex/);
    assert.doesNotMatch(setupContent, /upstream-100|refresh-100/);
    const signedOut = await request('/signout', formPost({}, { Cookie: siteSession, Origin: site }));
    assert.equal(signedOut.headers.get('Location'), '/');
    assert.match(signedOut.headers.get('Set-Cookie'), /__Host-screeb-setup=;[^,]+Max-Age=0/);

    const challengeResponse = await request('/mcp', jsonPost({}));
    assert.equal(challengeResponse.status, 401);
    assert.match(challengeResponse.headers.get('WWW-Authenticate'), /oauth-protected-resource/);
    const metadata = await request('/.well-known/oauth-protected-resource/mcp');
    assert.equal((await metadata.json()).resource, resource);
    const clientResponse = await request('/register', jsonPost({ client_name: 'Test MCP', redirect_uris: [callback],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }));
    assert.equal(clientResponse.status, 201);
    const { client_id } = await clientResponse.json();

    async function signIn(member, write) {
      const params = new URLSearchParams({ client_id, redirect_uri: callback, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', state: 'test-client-state', resource,
        scope: 'destiny.read' });
      const consent = await request(`/authorize?${params}`);
      assert.equal(consent.status, 200);
      assert.match(consent.headers.get('Content-Security-Policy'), /form-action 'self' https:\/\/www\.bungie\.net https:\/\/client\.example;/);
      const consentContent = await consent.text();
      assert.match(consentContent, /<h1>Approve MCP access<\/h1>/);
      assert.match(consentContent, /<strong>Test MCP<\/strong> is requesting permission/);
      const handle = consentContent.match(/name="handle" value="([^"]+)"/)[1];
      const form = { handle, decision: 'approve', ...(write && { allowGear: 'on' }) };
      const withoutCookie = await request('/authorize', formPost(form));
      assert.equal(withoutCookie.status, 400);
      const approved = await request('/authorize', formPost(form, { Cookie: cookies(consent) }));
      assert.equal(approved.status, 303);
      const upstream = new URL(approved.headers.get('Location'));
      assert.equal(upstream.origin, 'https://www.bungie.net');
      const state = upstream.searchParams.get('state');
      const redirectPath = `/auth/bungie/callback?code=${member}&state=${encodeURIComponent(state)}`;
      const completed = await request(redirectPath, { redirect: 'manual', headers: { Cookie: cookies(approved) } });
      assert.equal(completed.status, 303);
      const completedUrl = new URL(completed.headers.get('Location'));
      assert.equal(completedUrl.searchParams.get('state'), 'test-client-state');
      const token = await request('/token', formPost({ client_id, redirect_uri: callback, grant_type: 'authorization_code',
        code: completedUrl.searchParams.get('code'), code_verifier: verifier, resource }));
      const result = await token.json();
      assert.equal(token.status, 200, JSON.stringify(result));
      assert.equal(result.scope, write ? 'destiny.read destiny.write' : 'destiny.read');
      return result.access_token;
    }

    async function mcp(token, method, params) {
      const response = await request('/mcp', jsonPost({ jsonrpc: '2.0', id: 1, method, params },
        { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' }));
      assert.equal(response.status, 200);
      return (await response.json()).result;
    }

    const reader = await signIn('100', false);
    const builder = await signIn('200', true);
    for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      const initialized = await mcp(reader, 'initialize', { protocolVersion, capabilities: {},
        clientInfo: { name: 'Generic MCP client', version: '1.0.0' } });
      assert.equal(initialized.protocolVersion, protocolVersion);
      assert.ok(initialized.capabilities.tools);
    }
    assert.ok(!(await mcp(reader, 'tools/list')).tools.some(({ name }) => name === 'save_loadout'));
    assert.ok((await mcp(builder, 'tools/list')).tools.some(({ name }) => name === 'save_loadout'));
    for (const [token, name] of [[reader, 'Player 100'], [builder, 'Player 200']]) {
      const result = await mcp(token, 'tools/call', { name: 'get_account', arguments: {} });
      assert.equal(JSON.parse(result.content[0].text).bungieName, name);
    }
    const save = { name: 'save_loadout', arguments: { characterId: '300', slot: 1 } };
    assert.equal((await mcp(builder, 'tools/call', save)).isError, true);
    assert.deepEqual(writes, []);
    assert.equal((await mcp(builder, 'tools/call', { ...save, arguments: { ...save.arguments, overwrite: true } })).isError, undefined);
    assert.deepEqual(writes, [{ member: '200', characterId: '300', membershipType: 3, loadoutIndex: 0,
      nameHash: 2, colorHash: 3, iconHash: 4 }]);
  } finally {
    await worker.dispose();
  }
});
