import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

import { workerModules } from '../support/worker.mjs'
import { emptyMetrics, report } from '../../src/application/queue/metrics.ts'
import { toolNames } from '../../src/application/usage/calls.ts'
import release from '../../package.json' with { type: 'json' }

const site = 'https://screeb.example'
const resource = `${site}/mcp`
const callback = 'https://client.example/callback'
const verifier = 'screeb-test-pkce-code-verifier-with-more-than-43-characters'
const challenge = createHash('sha256').update(verifier).digest('base64url')

const cookies = (response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ')

const envelope = (ResponseData) => Response.json({ ErrorCode: 1, Response: ResponseData })

test('players can review loot and safely build and save gear with their own Bungie account', async () => {
  const writes = []
  const gearActions = []
  const definitionReads = new Map()
  let throttleNextSocket = false

  const items = {
    400: { itemHash: 700, itemInstanceId: '400', bucketHash: 1498876634 },
    401: { itemHash: 701, itemInstanceId: '401', bucketHash: 138197802 },
    402: { itemHash: 702, itemInstanceId: '402', bucketHash: 14239492 },
    403: { itemHash: 703, itemInstanceId: '403', bucketHash: 3284755031 },
    404: { itemHash: 701, itemInstanceId: '404', bucketHash: 215593132 },
    405: { itemHash: 701, itemInstanceId: '405', bucketHash: 1498876634 },
    406: { itemHash: 704, itemInstanceId: '406', bucketHash: 953998645 },
  }

  const definition = (name, itemType, bucketTypeHash, socket) => ({
    displayProperties: { name },
    itemType,
    inventory: { bucketTypeHash },
    classType: 3,
    ...(socket && { sockets: { socketEntries: [socket] } }),
  })

  const definitions = {
    700: definition('Old Rifle', 3, 1498876634),
    701: definition('Vault Rifle', 3, 1498876634, { randomizedPlugSetHash: 999 }),
    702: definition('Owned Armor', 2, 14239492, { reusablePlugSetHash: 9100 }),
    703: definition('Owned Subclass', 16, 3284755031, { reusablePlugSetHash: 9200 }),
    704: definition('Owned Heavy', 3, 953998645, { reusablePlugItems: [{ plugItemHash: 901 }] }),
    900: definition('Installed Perk'),
    901: definition('Rolled Perk'),
    902: definition('Unavailable Perk'),
    910: definition('Owned Mod'),
    920: definition('Unlocked Aspect'),
    790664812: { plug: { insertionRules: [{}, { failureMessage: 'Not Yet Unlocked' }] } },
    1869939007: { plug: { insertionRules: [{ failureMessage: 'Incompatible' }] } },
    2125848607: {
      ...definition('Xenology', 12),
      displayProperties: { name: 'Xenology', description: 'Complete Ops.' },
      value: { itemValue: [{ itemHash: 811, quantity: 1 }] },
    },
    811: definition('Exotic Cipher'),
  }

  const rankDefinitions = {
    'GuardianRank/8': { rankNumber: 8, displayProperties: { name: 'Justiciar' }, presentationNodeHash: 888 },
    'PresentationNode/888': { children: { presentationNodes: [{ presentationNodeHash: 889 }] } },
    'PresentationNode/889': { children: { records: [801, 802, 803].map((recordHash) => ({ recordHash })) } },
    'Record/802': { displayProperties: { name: 'Master Conquests', description: 'Complete Master Conquests.' } },
    'Record/803': { displayProperties: { name: 'Orders', description: 'Complete Orders.' } },
  }

  const rankData = { 801: { state: 67 }, 802: { state: 4, objectives: [{ progress: 1, completionValue: 2, complete: false }] } }
  const rankInfo = { currentGuardianRank: 9, renewedGuardianRank: 7 }

  const players = new Map(
    ['100', '200'].map((member) => [
      member,
      {
        vault: ['401'],
        inventory: ['402', '403', '404'],
        equipped: ['400'],
        plugs: { 401: 900, 402: 0, 403: 0 },
        loadouts: [['400'], [], []],
      },
    ]),
  )

  const itemSockets = (player, id) => ({
    sockets: [{ plugHash: player.plugs[id] ?? null, isVisible: true, isEnabled: player.inactiveItem !== id }],
  })

  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules(),
      compatibilityDate: '2026-12-09',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'fetch_redirect_error'],
      kvNamespaces: ['OAUTH_KV'],
      durableObjects: { PLAYER_STATE: { className: 'PlayerState', useSQLite: true } },
      bindings: {
        MCP_RESOURCE: resource,
        BUNGIE_API_KEY: 'test',
        BUNGIE_CLIENT_ID: 'test',
        BUNGIE_CLIENT_SECRET: 'test',
        OPENAI_APPS_CHALLENGE: 'openai-proof',
        GOOGLE_CONNECTED_APPS_TOKEN: 'google-proof',
        ONBOARDING_SESSION_KEY: Buffer.alloc(32, 1).toString('base64url'),
      },
      outboundService: async (request) => {
        const url = new URL(request.url)

        assert.equal(url.hostname, 'www.bungie.net')

        if (url.pathname === '/Platform/App/OAuth/token/') {
          const form = new URLSearchParams(await request.text())
          const code = form.get('code')

          assert.ok(code === '100' || code === '200')
          return Response.json({
            access_token: `upstream-${code}`,
            refresh_token: `refresh-${code}`,
            expires_in: 3600,
            membership_id: code,
          })
        }

        const member = request.headers.get('Authorization')?.split('-').at(-1)
        const player = players.get(member)

        if (url.pathname === '/Platform/Destiny2/Manifest/')
          return envelope({
            version: '245114.26.10.13.2000-1-bnet.66137',
            jsonWorldComponentContentPaths: { en: { DestinyLoadoutConstantsDefinition: '/common/destiny2_content/test.json' } },
          })
        if (url.pathname === '/common/destiny2_content/test.json')
          return Response.json({
            1: { loadoutNameHashes: [12, 2], loadoutColorHashes: [13, 3], loadoutIconHashes: [14, 4] },
          })

        const rankMatch = url.pathname.match(
          /^\/Platform\/Destiny2\/Manifest\/Destiny(GuardianRank|PresentationNode|Record)Definition\/(\d+)\/$/,
        )

        if (rankMatch) return envelope(rankDefinitions[`${rankMatch[1]}/${rankMatch[2]}`])
        const definitionMatch = url.pathname.match(/^\/Platform\/Destiny2\/Manifest\/DestinyInventoryItemDefinition\/(\d+)\/$/)

        if (definitionMatch) {
          assert.equal(member, undefined)
          const hash = definitionMatch[1]

          definitionReads.set(hash, (definitionReads.get(hash) ?? 0) + 1)
          return envelope(definitions[hash])
        }

        if (url.pathname === '/Platform/User/GetMembershipsForCurrentUser/') {
          return envelope({
            primaryMembershipId: member,
            bungieNetUser: { displayName: `Player ${member}` },
            destinyMemberships: [{ membershipId: member, membershipType: 3, displayName: `Player ${member}`, iconPath: 'extra-field' }],
          })
        }

        if (url.pathname === `/Platform/Destiny2/3/Profile/${member}/`) {
          if (player.testingProgress) {
            return envelope({
              profile: { data: rankInfo },
              profileRecords: { data: { records: rankData } },
              characterRecords: { data: { 301: { records: { 803: { state: 0 } } } } },
              characters: {
                data: {
                  300: { characterId: '300', classType: 1, dateLastPlayed: '2026-01-01' },
                  301: { characterId: '301', classType: 2, dateLastPlayed: '2026-01-02' },
                },
              },
              characterProgressions: {
                data: {
                  301: {
                    uninstancedItemObjectives: {
                      2125848607: [{ progress: 9, completionValue: 10, complete: false }],
                    },
                  },
                },
              },
              characterInventories: { data: { 301: { items: [{ itemHash: 3893112950 }] }, 300: { items: [] } } },
              characterEquipment: { data: { 301: { items: [] }, 300: { items: [{ itemHash: 4282591831 }] } } },
              profilePlugSets: {
                data: {
                  plugs: {
                    2676106717: [
                      { plugItemHash: 790664812, canInsert: false, insertFailIndexes: [1] },
                      { plugItemHash: 790664810, canInsert: true },
                      { plugItemHash: 1869939007, canInsert: false, insertFailIndexes: [0] },
                      { plugItemHash: 2835214903, canInsert: true },
                    ],
                  },
                },
              },
            })
          }

          return envelope({
            characters: { data: { 300: { characterId: '300', classType: 1, minutesPlayedTotal: 'extra-field' } } },
            profileInventory: { data: { items: player.vault.map((id) => items[id]) } },
            characterInventories: { data: { 300: { items: player.inventory.map((id) => items[id]) } } },
            characterEquipment: { data: { 300: { items: player.equipped.map((id) => items[id]) } } },
            profilePlugSets: { data: { plugs: { 9100: [{ plugItemHash: 910, canInsert: true }] } } },
            characterPlugSets: { data: { 300: { plugs: { 9200: [{ plugItemHash: 920, canInsert: true }] } } } },
            itemComponents: {
              sockets: { data: Object.fromEntries(player.equipped.map((id) => [id, itemSockets({ plugs: {} }, id)])) },
              instances: { data: { 401: { primaryStat: { value: 450 } }, 405: { primaryStat: { value: 10 } } } },
            },
            characterLoadouts: {
              data: {
                300: {
                  loadouts: player.loadouts.map((items, index) => ({
                    nameHash: items.length ? 2 : 2166136261,
                    colorHash: items.length ? 3 : 0,
                    iconHash: items.length ? 4 : 2166136261,
                    ...player.styles?.[index],
                    items: items.map((itemInstanceId) => ({ itemInstanceId })),
                  })),
                },
              },
            },
          })
        }

        const detailMatch = url.pathname.match(/^\/Platform\/Destiny2\/3\/Profile\/(\d+)\/Item\/(\d+)\/$/)

        if (detailMatch) {
          assert.equal(detailMatch[1], member)
          const id = detailMatch[2]

          return envelope({
            characterId: id === '401' || player.vault.includes(id) ? null : '300',
            item: { data: items[id] },
            sockets: { data: itemSockets(player, id) },
            reusablePlugs: {
              data: {
                plugs:
                  id === '401'
                    ? {
                        0: [
                          { plugItemHash: 900, canInsert: true },
                          { plugItemHash: 901, canInsert: true },
                          { plugItemHash: 902, canInsert: false },
                        ],
                      }
                    : {},
              },
            },
          })
        }

        if (url.pathname === '/Platform/Destiny2/Actions/Items/TransferItem/') {
          const { itemId } = await request.json()

          assert.equal(member, '200')
          player.vault = player.vault.filter((id) => id !== itemId)
          player.inventory.push(itemId)
          gearActions.push(`transfer:${itemId}`)
          return envelope(0)
        }

        if (url.pathname === '/Platform/Destiny2/Actions/Items/EquipItems/') {
          const { itemIds } = await request.json()

          assert.equal(member, '200')
          for (const id of itemIds) assert.ok(player.inventory.includes(id))
          player.equipped = itemIds
          player.inventory = player.inventory.filter((id) => !itemIds.includes(id))
          gearActions.push('equip')
          return envelope({ equipResults: itemIds.map((itemInstanceId) => ({ itemInstanceId, equipStatus: 1 })) })
        }

        if (url.pathname === '/Platform/Destiny2/Actions/Items/InsertSocketPlugFree/') {
          const { itemId, plug } = await request.json()

          assert.equal(member, '200')
          assert.ok(player.equipped.includes(itemId))
          assert.equal(plug.socketIndex, 0)
          assert.equal(plug.socketArrayType, 0)
          if (plug.plugItemHash === 902) return Response.json({ ErrorCode: 1676, ErrorStatus: 'DestinyPlugInsertionRulesFailed' })

          if (throttleNextSocket) {
            throttleNextSocket = false
            return Response.json({ ErrorCode: 35, ErrorStatus: 'PerEndpointRequestThrottleExceeded', ThrottleSeconds: 0.5 })
          }

          player.plugs[itemId] = plug.plugItemHash
          if (itemId === '406' && player.disableAfterInsert) player.inactiveItem = '402'
          gearActions.push(`plug:${itemId}:${plug.plugItemHash}`)
          return envelope(0)
        }

        if (url.pathname === '/Platform/Destiny2/Actions/Loadouts/SnapshotLoadout/') {
          const snapshot = await request.json()

          if (![2, 12].includes(snapshot.nameHash) || ![3, 13].includes(snapshot.colorHash) || ![4, 14].includes(snapshot.iconHash))
            return Response.json({ ErrorCode: 1622, ErrorStatus: 'DestinyInvalidRequest' })
          writes.push({ member, ...snapshot })
          player.loadouts[snapshot.loadoutIndex] = [...player.equipped]
          ;(player.styles ??= {})[snapshot.loadoutIndex] = {
            nameHash: snapshot.nameHash,
            colorHash: snapshot.colorHash,
            iconHash: snapshot.iconHash,
          }
          return envelope(0)
        }

        throw new Error(`Unexpected Bungie request ${url.pathname}`)
      },
    }),
  )

  try {
    const request = (path, init) => worker.dispatchFetch(`${site}${path}`, init)

    const jsonPost = (body, headers = {}) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

    const formPost = (body, headers = {}) => ({
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(body).toString(),
    })

    const landing = await request('/')

    assert.equal((await request('/review')).status, 404)
    assert.equal((await request('/constructor')).status, 404)

    for (const [path, method, allow] of [
      ['/', 'POST', 'GET'],
      ['/signout', 'GET', 'POST'],
      ['/account', 'PUT', 'GET, POST'],
      ['/authorize', 'DELETE', 'GET, POST'],
    ]) {
      const refused = await request(path, { method })

      assert.equal(refused.status, 405, path)
      assert.equal(refused.headers.get('Allow'), allow)
    }

    assert.equal(await (await request('/.well-known/openai-apps-challenge')).text(), 'openai-proof')
    assert.deepEqual(await (await request('/.well-known/google-connected-apps')).json(), { verification_tokens: ['google-proof'] })
    assert.ok((await (await request('/support')).text()).includes(resource))

    for (const path of ['/support', '/privacy']) {
      const text = await (await request(path)).text()

      assert.match(text, /href="\/account"/)
      assert.match(text, /Delete data and disconnect/)
    }

    assert.match(await (await request('/terms')).text(), /Terms of use/)
    const homeContent = await landing.text()

    assert.match(homeContent, /Sign in with Bungie/)
    assert.doesNotMatch(homeContent, /Open MCP setup|data-(if|text|value|on)=/)
    assert.match(homeContent, /rel="icon"[^>]+screeb\.svg/)
    assert.match(homeContent, /rel="icon"[^>]+favicon\.png/)
    assert.match(homeContent, /<img src="\/assets\/screeb\.svg"/)
    const loggedOutSetup = await request('/setup', { redirect: 'manual' })

    assert.equal(loggedOutSetup.headers.get('Location'), '/')
    const siteSignIn = await request('/signin', { redirect: 'manual' })
    const siteState = new URL(siteSignIn.headers.get('Location')).searchParams.get('state')

    assert.match(siteState, /^site-/)
    const siteReturn = `/auth/bungie/callback?code=100&state=${encodeURIComponent(siteState)}`
    const unsigned = await request(siteReturn, { redirect: 'manual' })

    assert.equal(unsigned.status, 400)
    const signedIn = await request(siteReturn, { redirect: 'manual', headers: { Cookie: cookies(siteSignIn) } })

    assert.equal(signedIn.headers.get('Location'), '/setup')
    assert.equal(signedIn.headers.get('Referrer-Policy'), 'no-referrer')
    const siteSession = cookies(signedIn)

    assert.match(siteSession, /__Host-screeb-setup=/)
    assert.doesNotMatch(siteSession, /upstream-100|refresh-100|Player 100/)
    const setup = await request('/setup', { headers: { Cookie: siteSession } })
    const setupContent = await setup.text()

    assert.match(setupContent, /Player 100/)
    assert.match(setupContent, /Manage Screeb data/)
    assert.match(setupContent, /value="https:\/\/screeb\.example\/mcp"/)
    assert.match(setupContent, /Remote HTTP clients/)
    assert.match(setupContent, /Clients that launch a local command \(stdio\)/)
    assert.match(setupContent, /mcp-remote/)
    assert.doesNotMatch(setupContent, /Codex/)
    assert.doesNotMatch(setupContent, /upstream-100|refresh-100/)
    const dashboard = (Cookie) => request('/api/ops/queue', { headers: { Cookie } })

    assert.equal((await dashboard('')).status, 401)
    assert.equal((await dashboard(siteSession)).status, 403)
    const opsKV = await worker.getKVNamespace('OAUTH_KV')

    await opsKV.put('ops:dashboard:owner:v1', createHash('sha256').update('100').digest('hex'))
    const reportKey = `queue:v1:${new Date().toISOString().slice(0, 10)}`
    const counts = emptyMetrics()

    counts.runs.completed = 3
    counts.confirmed = 15
    await opsKV.put(reportKey, JSON.stringify({ ...report(counts), debug: 'not-for-dashboard' }))
    const metricsResponse = await dashboard(siteSession)

    assert.equal(metricsResponse.status, 200)
    assert.match(metricsResponse.headers.get('cache-control'), /no-store/)
    const metrics = await metricsResponse.json()

    assert.equal(metrics.days.length, 30)
    assert.equal(metrics.days[0].metrics, null)
    assert.equal(metrics.days.at(-1).metrics.attempts, 3)
    assert.equal(metrics.days.at(-1).metrics.confirmed, 15)
    assert.doesNotMatch(JSON.stringify(metrics), /not-for-dashboard|900100|upstream-|Player/)
    const login = await request('/signin?next=dashboard', { redirect: 'manual' })
    const returnState = new URL(login.headers.get('Location')).searchParams.get('state')

    const other = await request(`/auth/bungie/callback?code=200&state=${returnState}`, {
      redirect: 'manual',
      headers: { Cookie: cookies(login) },
    })

    assert.equal(other.headers.get('Location'), '/dashboard/')
    assert.equal((await dashboard(cookies(other))).status, 403)
    assert.equal((await request('/api/ops/queue', { headers: { Cookie: siteSession, Origin: 'https://other.example' } })).status, 403)
    const signedOut = await request('/signout', formPost({}, { Cookie: siteSession, Origin: site }))

    assert.equal(signedOut.headers.get('Location'), '/')
    assert.match(signedOut.headers.get('Set-Cookie'), /__Host-screeb-setup=;[^,]+Max-Age=0/)

    const challengeResponse = await request('/mcp', jsonPost({}))

    assert.equal(challengeResponse.status, 401)
    assert.match(challengeResponse.headers.get('WWW-Authenticate'), /oauth-protected-resource/)
    const metadata = await request('/.well-known/oauth-protected-resource/mcp')

    assert.equal((await metadata.json()).resource, resource)

    const clientResponse = await request(
      '/register',
      jsonPost({
        client_name: 'Test MCP',
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    )

    assert.equal(clientResponse.status, 201)
    const { client_id: firstClient } = await clientResponse.json()

    const refreshTokens = new Map()

    const signIn = async (member, write, clientId = firstClient) => {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callback,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'test-client-state',
        resource,
        scope: 'destiny.read',
      })

      const consent = await request(`/authorize?${params}`)

      assert.equal(consent.status, 200)
      assert.match(
        consent.headers.get('Content-Security-Policy'),
        /form-action 'self' https:\/\/www\.bungie\.net https:\/\/client\.example;/,
      )
      const consentContent = await consent.text()

      assert.doesNotMatch(consentContent, /Reviewer sandbox/)
      assert.match(consentContent, /<h1>Approve MCP access<\/h1>/)
      assert.match(consentContent, /<strong>Test MCP<\/strong> is requesting permission/)
      assert.match(consentContent, /first-seen times/)
      assert.match(consentContent, /subclass settings/)
      const handle = consentContent.match(/name="handle" value="([^"]+)"/)[1]
      const form = { handle, decision: 'approve', ...(write && { allowGear: 'on' }) }
      const withoutCookie = await request('/authorize', formPost(form))

      assert.equal(withoutCookie.status, 400)
      const approved = await request('/authorize', formPost(form, { Cookie: cookies(consent) }))

      assert.equal(approved.status, 303)
      const upstream = new URL(approved.headers.get('Location'))

      assert.equal(upstream.origin, 'https://www.bungie.net')
      const state = upstream.searchParams.get('state')
      const redirectPath = `/auth/bungie/callback?code=${member}&state=${encodeURIComponent(state)}`
      const completed = await request(redirectPath, { redirect: 'manual', headers: { Cookie: cookies(approved) } })

      assert.equal(completed.status, 303)
      const completedUrl = new URL(completed.headers.get('Location'))

      assert.equal(completedUrl.searchParams.get('state'), 'test-client-state')

      const token = await request(
        '/token',
        formPost({
          client_id: clientId,
          redirect_uri: callback,
          grant_type: 'authorization_code',
          code: completedUrl.searchParams.get('code'),
          code_verifier: verifier,
          resource,
        }),
      )

      const result = await token.json()

      assert.equal(token.status, 200, JSON.stringify(result))
      assert.equal(result.scope, write ? 'destiny.read destiny.write' : 'destiny.read')
      refreshTokens.set(result.access_token, result.refresh_token)
      return result.access_token
    }

    const mcp = async (token, method, params) => {
      const response = await request(
        '/mcp',
        jsonPost(
          { jsonrpc: '2.0', id: 1, method, params },
          { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'x-screeb-review': 'full' },
        ),
      )

      assert.equal(response.status, 200)
      return (await response.json()).result
    }

    const reader = await signIn('100', false)
    const builder = await signIn('200', true)

    for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) {
      const initialized = await mcp(reader, 'initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'Generic MCP client', version: '1.0.0' },
      })

      assert.equal(initialized.protocolVersion, protocolVersion)
      assert.deepEqual(initialized.serverInfo.icons, [
        { src: `${site}/assets/screeb.svg`, mimeType: 'image/svg+xml' },
        { src: `${site}/favicon.png`, mimeType: 'image/png', sizes: ['512x512'] },
      ])
      assert.equal(initialized.serverInfo.version, release.version)
      assert.ok(initialized.capabilities.tools)
    }

    assert.ok(
      !(await mcp(reader, 'tools/list')).tools.some(({ name }) =>
        ['loadout_save', 'gear_move', 'gear_configure', 'build_execute'].includes(name),
      ),
    )
    const catalog = (await mcp(builder, 'tools/list')).tools

    assert.equal(catalog.length, 16)
    assert.deepEqual(catalog.map((tool) => tool.name).sort(), toolNames)
    assert.equal(new Set(catalog.map((tool) => tool.annotations.title)).size, catalog.length)

    const writesData = new Set([
      'preferences_update',
      'loot_checkpoint',
      'operation_update',
      'build_execute',
      'loadout_save',
      'loadout_equip',
      'loadout_style',
      'gear_move',
      'gear_configure',
    ])

    const serverInfo = await mcp(builder, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Catalog reviewer', version: '1' },
    })

    for (const tool of catalog) {
      assert.match(tool.annotations.title, /^[A-Z].+ /, tool.name)
      assert.equal(tool.annotations.destructiveHint, writesData.has(tool.name), tool.name)
      assert.equal(tool.annotations.readOnlyHint, !writesData.has(tool.name), tool.name)
      assert.ok(!serverInfo.instructions.includes(tool.name))

      for (const other of catalog) {
        if (tool.name !== other.name) assert.ok(!JSON.stringify([tool.description, tool.inputSchema]).includes(other.name), tool.name)
      }
    }

    assert.deepEqual(new Set(catalog.filter((t) => t.annotations.destructiveHint).map((t) => t.name)), writesData)

    for (const [token, name] of [
      [reader, 'Player 100'],
      [builder, 'Player 200'],
    ]) {
      const result = await mcp(token, 'tools/call', { name: 'guardian_inspect', arguments: { view: 'account' } })

      assert.equal(JSON.parse(result.content[0].text).data.bungieName, name)
      assert.doesNotMatch(result.content[0].text, /extra-field/)
      const characters = await mcp(token, 'tools/call', { name: 'guardian_inspect', arguments: {} })

      assert.doesNotMatch(characters.content[0].text, /extra-field/)
    }

    const usage = (session = siteSession, days = 14) => request(`/api/ops/usage?days=${days}`, { headers: { Cookie: session } })

    assert.equal((await usage('', 14)).status, 401)
    assert.equal((await usage(cookies(other), 14)).status, 403)
    assert.equal((await usage(siteSession, 60)).status, 400)

    const calls = async (expected) => {
      for (let i = 0; i < 40; i++) {
        const res = await usage()

        assert.equal(res.status, 200)
        const payload = await res.json()

        if (payload.totals.calls >= expected) return payload
        await new Promise((resolve) => setTimeout(resolve, 25))
      }

      assert.fail('Expected usage events')
    }

    const stats = await calls(4)

    assert.equal(stats.totals.calls, 4)
    assert.equal(stats.totals.players, 2)
    assert.equal(stats.tools.find((row) => row.name === 'guardian_inspect').calls, 4)
    assert.equal(stats.people.length, 2)
    assert.equal(stats.people[0].label.length, 10)
    assert.doesNotMatch(JSON.stringify(stats), /Player |upstream|refresh-|characterId|membershipId|test-client/)
    const save = { name: 'loadout_save', arguments: { characterId: '300', slot: 1 } }

    assert.equal((await mcp(builder, 'tools/call', save)).isError, true)
    assert.deepEqual(writes, [])
    assert.equal((await mcp(builder, 'tools/call', { ...save, arguments: { ...save.arguments, overwrite: true } })).isError, undefined)
    const afterSave = await calls(6)

    assert.equal(afterSave.totals.errors, 1)
    assert.equal(afterSave.tools.find((row) => row.name === 'loadout_save').errors, 1)
    assert.equal(afterSave.totals.calls, 6)
    const protocol = '2026-07-28'

    const nativeResult = await request('/mcp', {
      ...jsonPost(
        {
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: {
            name: 'guardian_inspect',
            arguments: { view: 'account' },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': protocol,
              'io.modelcontextprotocol/clientInfo': { name: 'Claude Code', version: '1' },
            },
          },
        },
        {
          Authorization: `Bearer ${reader}`,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'guardian_inspect',
          'MCP-Protocol-Version': protocol,
          'x-screeb-country': 'FR',
          'x-screeb-client': 'Gemini',
        },
      ),
      cf: { country: 'VN' },
    })

    assert.equal(nativeResult.status, 200)
    const nativeUsage = await calls(7)

    assert.equal(nativeUsage.platforms.find((row) => row.name === 'Claude Code').calls, 1)
    assert.equal(
      nativeUsage.countries.find((row) => row.name === 'VN')?.calls,
      (afterSave.countries.find((row) => row.name === 'VN')?.calls ?? 0) + 1,
    )
    assert.equal(nativeUsage.totals.players, 2)
    assert.deepEqual(writes, [
      { member: '200', characterId: '300', membershipType: 3, loadoutIndex: 0, nameHash: 12, colorHash: 13, iconHash: 14 },
    ])

    const call = async (token, name, args) => {
      const result = await mcp(token, 'tools/call', { name, arguments: args })

      assert.ok(result && !result.isError, `${name} ${result?.content?.[0]?.text}`)
      const payload = JSON.parse(result.content[0].text)

      assert.deepEqual(payload, result.structuredContent)
      return ['characters', 'loadouts'].includes(args.view) || (name === 'guardian_inspect' && !args.view)
        ? payload.data.items
        : payload.data
    }

    const secondClient = await request(
      '/register',
      jsonPost({
        client_name: 'Test MCP',
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    )

    const secondReader = await signIn('100', false, (await secondClient.json()).client_id)
    const defaults = { explosivePve: true, prefer: ['Sunshot'] }

    await call(reader, 'preferences_update', { action: 'update', values: defaults })
    assert.deepEqual(await call(secondReader, 'guardian_inspect', { view: 'preferences' }), defaults)
    assert.deepEqual(await call(builder, 'guardian_inspect', { view: 'preferences' }), {})
    await call(secondReader, 'preferences_update', { action: 'clear' })
    assert.deepEqual(await call(reader, 'guardian_inspect', { view: 'preferences' }), {})
    await call(reader, 'preferences_update', { action: 'update', values: defaults })
    players.get('100').testingProgress = true
    const plan = await call(reader, 'progress_guide', {})

    assert.equal(plan.character.className, 'Warlock')
    assert.equal(plan.guardianRank.target, 8)
    assert.equal(plan.guardianRank.remaining[0].counts[0].remaining, 1)
    assert.equal(plan.recommendations[0].action, 'Claim Orders in Journey.')
    assert.equal(plan.quests.active[0].reward, 'Exotic Cipher')
    assert.equal(plan.prismatic.rewards.find((r) => r.name === 'Stormtrance').status, 'unknown')
    const aspects = await call(reader, 'progress_guide', { className: 'Warlock', focus: 'aspects' })

    assert.deepEqual(
      aspects.recommendations.map((r) => r.action),
      ['The Hollow, Part I'],
    )
    assert.equal(aspects.guardianRank, undefined)
    const hunter = await call(reader, 'progress_guide', { className: 'Hunter', focus: 'aspects' })

    assert.equal(hunter.prismatic.rewards[0].name, 'Gunpowder Gamble')
    assert.deepEqual(hunter.recommendations, [])
    assert.equal(hunter.prismatic.status, 'partial')
    const rankPlan = () => call(reader, 'progress_guide', { focus: 'rank' })

    rankData[802] = { state: 36 }
    assert.equal((await rankPlan()).recommendations.length, 1)
    delete rankData[802]
    assert.equal((await rankPlan()).guardianRank.status, 'partial')
    rankData[802] = { state: 1 }
    rankData[803] = { state: 1 }
    assert.equal((await rankPlan()).guardianRank.status, 'ready_to_rank_up')
    rankInfo.renewedGuardianRank = 11
    assert.equal((await rankPlan()).guardianRank.status, 'maximum')
    players.get('100').testingProgress = false
    assert.deepEqual(gearActions, [])
    const baseline = await call(builder, 'loot_checkpoint', {})

    assert.ok(baseline.baselineCreated)
    assert.deepEqual(
      baseline.items.map(({ itemId }) => itemId),
      ['404'],
    )
    players.get('200').inventory.push('405')
    const loot = await call(builder, 'loot_checkpoint', {})

    assert.equal(loot.newCount, 1)
    assert.ok(loot.items.find(({ itemId }) => itemId === '405').firstSeenAt)
    assert.equal(
      (await call(reader, 'loot_checkpoint', {})).items.some(({ itemId }) => itemId === '405'),
      false,
    )

    const gear = await call(builder, 'inventory_search', { detail: 'ready', characterId: '300', itemHashes: [701, 9999] })

    assert.deepEqual(gear.unownedHashes, [9999])
    assert.ok(gear.items[0].copies.some(({ itemId, location }) => itemId === '401' && location === 'vault'))
    const rifleDefinitionReads = definitionReads.get('701')
    const strongGear = await call(builder, 'inventory_search', { detail: 'ready', characterId: '300', itemHashes: [701], minPower: 400 })

    assert.deepEqual(
      strongGear.items[0].copies.map(({ itemId }) => itemId),
      ['401'],
    )
    assert.equal(definitionReads.get('701'), rifleDefinitionReads)
    const roll = await call(builder, 'inventory_search', { detail: 'sockets', characterId: '300', itemId: '401', socketIndex: 0 })

    assert.ok(roll.options.some(({ plugHash, name }) => plugHash === 901 && name === 'Rolled Perk'))
    assert.ok(!roll.options.some(({ plugHash }) => plugHash === 999))
    const subclass = await call(builder, 'inventory_search', { detail: 'sockets', characterId: '300', itemId: '403', socketIndex: 0 })

    assert.ok(subclass.options.some(({ plugHash, canInsert }) => plugHash === 920 && canInsert))

    const target = { characterId: '300' }
    const itemIds = ['401', '402', '403']

    assert.equal((await call(builder, 'gear_move', { destination: 'equipped', ...target, itemIds, preview: true })).ready, true)
    const vaultSockets = await call(builder, 'gear_configure', { ...target, changes: [{ itemId: '401', socketIndex: 0, plugHash: 901 }] })

    assert.equal(vaultSockets.ready, false)
    assert.deepEqual(gearActions, [])
    assert.equal((await call(builder, 'gear_move', { destination: 'equipped', ...target, itemIds, preview: false })).complete, true)

    const sockets = [
      { itemId: '401', socketIndex: 0, plugHash: 901 },
      { itemId: '402', socketIndex: 0, plugHash: 910 },
      { itemId: '403', socketIndex: 0, plugHash: 920 },
    ]

    const expected = { itemIds, sockets }

    const refused = await call(builder, 'gear_configure', {
      ...target,
      preview: false,
      changes: [sockets[1], { ...sockets[0], plugHash: 902 }, sockets[2]],
    })

    assert.equal(refused.complete, false)
    assert.deepEqual(
      refused.installed.map(({ itemId }) => itemId),
      ['402'],
    )
    const premature = await call(builder, 'loadout_save', { ...target, slot: 2, expected })

    assert.equal(premature.saved, false)
    assert.equal(writes.length, 1)

    assert.equal((await call(builder, 'gear_configure', { ...target, changes: sockets, preview: false })).complete, true)
    assert.deepEqual(gearActions, ['transfer:401', 'equip', 'plug:402:910', 'plug:401:901', 'plug:403:920'])
    assert.ok((await call(builder, 'guardian_inspect', { view: 'verify', ...target, expected })).matches)
    const saved = await call(builder, 'loadout_save', { ...target, slot: 2, expected })

    assert.equal(saved.savedSlot, 2)
    assert.equal(writes.length, 2)

    // A freshly transferred item still reports the wrong owner through GetItem.
    // Resume the same plan after equip and after a bounded socket batch.
    const player = players.get('200')

    player.equipped = ['400']
    player.inventory = ['402', '403', '406']
    player.vault = ['401']
    player.plugs = { 401: 900 }
    gearActions.length = 0

    const wholeBuild = {
      ...target,
      slot: 3,
      itemIds: [...itemIds, '406'],
      sockets: [...sockets, { itemId: '406', socketIndex: 0, plugHash: 901 }],
    }

    const preview = await call(builder, 'build_preview', wholeBuild)

    assert.equal(preview.status, 'preview')
    assert.deepEqual(preview.emptySlots, [3])
    assert.equal((await call(builder, 'build_preview', { ...wholeBuild, slot: 1 })).status, 'blocked')
    assert.deepEqual(gearActions, [])
    const approved = { ...target, planId: preview.planId, approved: true }

    throttleNextSocket = true
    player.disableAfterInsert = true
    const inactive = await call(builder, 'build_execute', approved)

    assert.equal(inactive.status, 'blocked', JSON.stringify(inactive))
    assert.equal(throttleNextSocket, false)
    assert.equal(inactive.verification.inactiveSockets[0].itemId, '402')
    assert.equal(writes.length, 2)
    delete player.inactiveItem
    const finalSave = await call(builder, 'build_execute', approved)

    assert.equal(finalSave.status, 'saved', JSON.stringify(finalSave))
    assert.deepEqual(gearActions, ['transfer:401', 'equip', 'plug:401:901', 'plug:402:910', 'plug:403:920', 'plug:406:901'])
    assert.deepEqual(player.loadouts[2], wholeBuild.itemIds)
    assert.equal((await call(builder, 'build_execute', approved)).status, 'saved')
    assert.equal(writes.length, 3)

    // Only the signed-in account can be affected, including when a stale tab submits after an account switch.
    const management = (cookie) => request('/account', { redirect: 'manual', headers: { Cookie: cookie } })

    assert.equal((await management('')).headers.get('Location'), '/')
    const page = await (await management(siteSession)).text()

    assert.match(page, /Player 100/)
    const nonce = page.match(/name="nonce" value="([^"]+)"/)[1]
    const manage = (body, origin = site) => request('/account', formPost(body, { Cookie: siteSession, Origin: origin }))
    const erase = { action: 'all', confirm: 'all', nonce }

    assert.equal((await manage(erase, 'https://other.example')).status, 403)
    assert.equal((await manage({ ...erase, nonce: 'wrong' })).status, 403)
    assert.equal((await manage({ ...erase, confirm: 'loot' })).status, 403)
    assert.equal((await manage({ action: 'all', nonce })).status, 403)
    assert.equal((await call(reader, 'loot_checkpoint', {})).baselineCreated, false)
    assert.match(page, /Clear loot history/)
    const cleared = await manage({ action: 'loot', confirm: 'loot', nonce })

    assert.equal(cleared.headers.get('Location'), '/account')
    assert.match(await (await management(siteSession)).text(), /No loot history is stored/)
    assert.equal((await call(reader, 'inventory_search', { detail: 'recent' })).checkedAt, undefined)
    assert.equal((await call(reader, 'loot_checkpoint', {})).baselineCreated, true)
    const disconnected = await manage({ ...erase, userId: '200' })

    assert.match(await disconnected.text(), /Screeb data deleted/)
    assert.match(disconnected.headers.get('Set-Cookie'), /Max-Age=0/)
    assert.equal((await management(siteSession)).headers.get('Location'), '/')
    assert.equal((await dashboard(siteSession)).status, 401)
    assert.equal((await usage()).status, 401)
    const newLogin = await request('/signin?next=dashboard', { redirect: 'manual' })
    const newState = new URL(newLogin.headers.get('Location')).searchParams.get('state')

    const owner = await request(`/auth/bungie/callback?code=100&state=${newState}`, {
      redirect: 'manual',
      headers: { Cookie: cookies(newLogin) },
    })

    assert.equal((await (await usage(cookies(owner))).json()).totals.players, 1)

    const rejected = await request(
      '/mcp',
      jsonPost(
        { jsonrpc: '2.0', id: 4, method: 'tools/list' },
        { Authorization: `Bearer ${reader}`, Accept: 'application/json, text/event-stream', 'x-screeb-authorized-at': '9999999999999' },
      ),
    )

    assert.equal(rejected.status, 401)

    const revokedRefresh = await request(
      '/token',
      formPost({ client_id: firstClient, grant_type: 'refresh_token', refresh_token: refreshTokens.get(reader), resource }),
    )

    assert.equal((await revokedRefresh.json()).error, 'invalid_grant')
    assert.equal((await call(builder, 'loot_checkpoint', {})).baselineCreated, false)
    const reconnected = await signIn('100', false)

    assert.deepEqual(await call(reconnected, 'guardian_inspect', { view: 'preferences' }), {})
    assert.equal((await call(reconnected, 'loot_checkpoint', {})).baselineCreated, true)
    assert.equal((await manage(erase)).status, 303)
    assert.equal((await call(reconnected, 'loot_checkpoint', {})).baselineCreated, false)
    assert.equal(writes.length, 3)
  } finally {
    await worker.dispose()
  }
})
