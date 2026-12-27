import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

import { workerModules } from '../support/worker.mjs'

const site = 'https://screeb.example'
const resource = `${site}/mcp`
const callback = 'https://client.example/callback'
const password = randomBytes(32).toString('base64url')
const hash = (value) => createHash('sha256').update(value)

const json = (value, headers = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(value),
})

const form = (body, headers = {}) => ({
  method: 'POST',
  redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: site, ...headers },
  body: new URLSearchParams(body).toString(),
})

test('reviewer OAuth and every tool work on isolated sample data without Bungie or network access', async (t) => {
  const outbound = []

  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: workerModules(),
      compatibilityDate: '2026-12-09',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public', 'fetch_redirect_error'],
      kvNamespaces: ['OAUTH_KV'],
      durableObjects: { PLAYER_STATE: { className: 'PlayerState', useSQLite: true } },
      bindings: {
        MCP_RESOURCE: resource,
        REVIEW_PASSWORD_SHA256: hash(password).digest('hex'),
        ONBOARDING_SESSION_KEY: randomBytes(32).toString('base64url'),
      },
      outboundService: async (req) => {
        outbound.push(new URL(req.url).origin)
        return new Response(null, { status: 500 })
      },
    }),
  )

  t.after(() => worker.dispose())
  const request = (path, init) => worker.dispatchFetch(site + path, init)

  assert.match(await (await request('/review')).text(), /Connect demo Warlock/)

  const { client_id } = await (
    await request(
      '/register',
      json({
        client_name: 'Review harness',
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    )
  ).json()

  const login = async (options = {}) => {
    const verifier = randomBytes(32).toString('base64url')

    const params = new URLSearchParams({
      client_id,
      redirect_uri: callback,
      response_type: 'code',
      code_challenge: hash(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource,
      scope: 'destiny.read',
      state: 'review-state',
    })

    const page = await request(`/authorize?${params}`)

    assert.equal(page.headers.get('Referrer-Policy'), 'same-origin')
    const html = await page.text()

    assert.match(html, /Reviewer sandbox/)
    assert.ok(!html.includes(password))
    const handle = html.match(/name="handle" value="([^"]+)"/)[1]

    const Cookie = page.headers
      .getSetCookie()
      .map((s) => s.split(';')[0])
      .join('; ')

    const fields = { handle, username: 'reviewer', password, decision: 'review', ...options }
    const approve = (changes, headers) => request('/authorize', form({ ...fields, ...changes }, { Cookie, ...headers }))

    assert.equal((await approve({ password: 'x'.repeat(43) })).status, 403)
    assert.equal((await approve({ username: 'other' })).status, 403)
    assert.equal((await approve({}, { Origin: 'https://client.example' })).status, 403)
    assert.equal((await approve({}, { Cookie: '' })).status, 400)
    const approved = await approve({})

    assert.equal(approved.status, 303)
    const location = new URL(approved.headers.get('Location'))

    assert.equal(location.origin + location.pathname, callback)
    assert.equal(location.searchParams.get('state'), 'review-state')
    assert.ok(!location.href.includes(password))

    const response = await request(
      '/token',
      form({
        client_id,
        grant_type: 'authorization_code',
        redirect_uri: callback,
        code: location.searchParams.get('code'),
        code_verifier: verifier,
        resource,
      }),
    )

    assert.equal(response.status, 200)
    const token = await response.json()

    assert.equal(token.scope, options.allowGear ? 'destiny.read destiny.write' : 'destiny.read')
    return token
  }

  const rpc = async (token, method, params) => {
    const res = await request(
      '/mcp',
      json(
        { jsonrpc: '2.0', id: 1, method, params },
        {
          Authorization: `Bearer ${token.access_token}`,
          Accept: 'application/json, text/event-stream',
          'x-screeb-bungie-token': 'ignore-me',
          'x-screeb-review': 'full',
          'x-screeb-write': '1',
        },
      ),
    )

    assert.equal(res.status, 200)
    return (await res.json()).result
  }

  const tested = new Set()

  const call = async (token, name, args = {}) => {
    const result = await rpc(token, 'tools/call', { name, arguments: args })

    assert.ok(result && !result.isError, `${name} ${result?.content?.[0]?.text}`)
    assert.match(result.content[1].text, /Sandbox simulation/)
    tested.add(name)
    const payload = JSON.parse(result.content[0].text)

    assert.deepEqual(payload, result.structuredContent)
    return ['characters', 'loadouts'].includes(args.view) || (name === 'guardian_inspect' && !args.view) ? payload.data.items : payload.data
  }

  const builder = await login({ allowGear: 'on' })
  const read = await login()
  const full = await login({ allowGear: 'on', fullSlots: 'on' })

  const init = await rpc(builder, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'Review harness', version: '1' },
  })

  assert.match(init.instructions, /sandbox/)
  assert.equal((await call(builder, 'guardian_inspect', { view: 'account' })).bungieName, 'Screeb Demo')
  const [character] = await call(builder, 'guardian_inspect')

  assert.equal(character.className, 'Warlock')
  const target = { characterId: character.characterId }

  const fashionRequest = ({ action, approval, ...outfit }) => {
    if (action === 'list') return { name: 'guardian_inspect', arguments: { view: 'outfits' } }
    if (action === 'save' || action === 'delete')
      return { name: 'preferences_update', arguments: { action: `${action}_outfit`, outfit: { ...target, ...outfit } } }
    if (action === 'apply') return { name: 'gear_configure', arguments: { ...target, outfit, approval, preview: false } }
    return { name: 'build_design', arguments: { ...target, mode: action === 'options' ? 'cosmetics' : 'fashion', outfit } }
  }

  const outfit = (args) => {
    const request = fashionRequest(args)

    return call(builder, request.name, request.arguments)
  }

  const help = await call(builder, 'screeb_discover', { intent: 'catalyst' })

  assert.equal(help.capabilities[0].tool, 'progress_guide')
  const permitted = await call(read, 'screeb_discover', {})

  assert.ok(permitted.capabilities.every((c) => !['queue', 'gear'].includes(c.effect)))
  const wardrobe = await outfit({ action: 'options', query: 'leather', kind: 'shader' })

  assert.equal(wardrobe.options[0].slots.length, 5)
  const cow = await outfit({ goal: 'space cowboy' })

  assert.equal(cow.changes.length, 6)
  assert.equal(cow.outfit.helmet.ornament, 2014814167)
  assert.equal(cow.outfit.legs.shader, 1335424935)
  assert.equal((await call(read, 'build_design', { ...target, mode: 'fashion', outfit: { shader: 2653012761 } })).approval, undefined)

  const rejected = async (token, args) => {
    const r = await rpc(token, 'tools/call', fashionRequest(args))

    assert.ok(!r || r.isError)
  }

  await rejected(read, { action: 'apply', goal: 'space cowboy', approval: cow.approval })
  await rejected(builder, { action: 'apply', shader: 2653012761, approval: cow.approval })
  const single = { pieces: { helmet: { ornament: 2014814167 } } }
  const helmet = await outfit(single)

  assert.equal(helmet.changes.length, 1)
  await outfit({ ...single, action: 'save', name: 'Western' })
  await rejected(builder, { action: 'save', name: 'western' })
  assert.deepEqual((await outfit({ action: 'list' })).presets, ['Western'])
  assert.equal((await outfit({})).outfit.helmet.ornament, 702981643)
  assert.equal((await outfit({ action: 'apply', preset: 'Western', approval: helmet.approval })).complete, true)
  assert.equal((await outfit({ preset: 'Western' })).changes.length, 0)
  await rejected(builder, { action: 'apply', goal: 'space cowboy', approval: cow.approval })
  assert.equal((await outfit({ pieces: { legs: { ornament: 2014814167 } } })).ready, false)
  await outfit({ action: 'delete', name: 'Western' })
  assert.deepEqual((await outfit({ action: 'list' })).presets, [])
  const found = await call(read, 'inventory_search', { ...target, type: 'Scout Rifle', limit: 1 })

  assert.equal(found.copies, 3)
  assert.equal(found.definitions, 1)
  assert.equal(found.postmaster.copies, 1)
  assert.ok(found.complete && found.nextCursor)
  const sets = await call(read, 'build_design', { mode: 'compare', ...target, subclass: 'Solar', goal: 'Support' })

  assert.equal(sets.options[0].anchor, 'Phoenix Protocol')
  assert.ok(sets.options[0].selection.sockets.some((s) => s.itemId === '1005' && s.plugHash === 2485657760))
  await call(read, 'preferences_update', { action: 'update', values: { explosivePve: true } })
  assert.deepEqual(await call(read, 'guardian_inspect', { view: 'preferences' }), { explosivePve: true })
  const designed = await call(read, 'build_design', { ...target, goal: 'Support', subclass: 'Solar' })

  assert.ok(designed.builds.length, JSON.stringify(designed.gaps))
  const autoPreview = await call(read, 'build_preview', { proposalId: designed.proposalId })

  assert.equal(autoPreview.status, 'preview')
  const styled = await call(builder, 'build_design', { ...target, goal: 'Support', subclass: 'Solar', outfit: { goal: 'space cowboy' } })

  assert.ok(styled.outfit.length > 0)
  assert.ok(styled.builds[0].sockets.length > designed.builds[0].sockets.length)
  assert.ok((await rpc(read, 'tools/call', { name: 'build_preview', arguments: { proposalId: styled.proposalId } })).isError)
  assert.ok((await rpc(builder, 'tools/call', { name: 'build_preview', arguments: { proposalId: styled.proposalId, slot: 3 } })).isError)
  const checked = await call(read, 'build_design', { ...designed.builds[0], mode: 'validate' })

  assert.deepEqual(checked.builds, designed.builds, JSON.stringify(checked.gaps))

  const group = await call(read, 'build_design', {
    ...target,
    requests: [
      { subclass: 'Solar', slot: 2 },
      { subclass: 'Solar', slot: 3 },
    ],
  })

  assert.deepEqual(
    group.builds.map((b) => b.slot),
    [2, 3],
  )
  const noMods = await call(read, 'build_design', { mode: 'compare', ...target, subclass: 'Solar', armorMods: false })

  assert.ok(!noMods.options[0].selection.sockets.some((s) => s.itemId === '1005'))
  assert.ok(sets.options[0].abilities.includes('Well of Radiance'))
  const plan = await call(builder, 'progress_guide', { className: 'Warlock' })

  assert.equal(plan.guardianRank.target, 8)
  assert.equal(plan.guardianRank.remaining.find((r) => r.status === 'incomplete').counts[0].remaining, 1)
  assert.match(plan.recommendations[0].action, /Claim Champion victories/)
  assert.equal(plan.quests.active[0].reward, 'Exotic Cipher')
  const aspects = await call(builder, 'progress_guide', { focus: 'aspects' })

  assert.deepEqual(
    aspects.recommendations.map((r) => r.action),
    ['The Hollow, Part I'],
  )
  assert.equal((await call(builder, 'progress_guide', { focus: 'rotation' })).milestones[0].activities[0].name, 'The Glassway')
  assert.equal((await call(builder, 'progress_guide', { ...target, focus: 'quests' })).objectives[0].quest, 'Xenology')
  const path = await call(read, 'progress_guide', { focus: 'path', ...target, hash: 88 })

  assert.equal(path.currentStep, 1)
  assert.equal((await call(read, 'progress_guide', { focus: 'path', query: 'Xenology' })).currentStep, 1)
  assert.equal(path.steps[1].status, 'later')
  const titles = await call(read, 'progress_guide', { focus: 'title' })

  assert.equal(titles.items[0].remaining, 1)
  assert.equal(titles.items[0].objectives[1].status, 'claim')
  const weekly = await call(read, 'progress_guide', { focus: 'weekly' })

  assert.equal(weekly.items[0].status, 'incomplete')
  assert.equal(weekly.seasonal.items[0].name, 'Weekly strikes')
  assert.equal((await call(read, 'progress_guide', { focus: 'collection' })).items[0].acquired, false)
  assert.equal((await call(read, 'progress_guide', { focus: 'catalyst' })).items[0].counts[0].progress, 30)
  assert.equal((await call(read, 'progress_guide', { focus: 'pattern' })).items[0].counts[0].target, 5)
  const rating = await call(read, 'inventory_search', { detail: 'rolls', itemId: '1011' })

  assert.equal(rating.total, 3)
  assert.ok(rating.items.find((r) => r.itemId === '1011').reasons.includes('Locked'))
  assert.equal(rating.items.find((r) => r.itemId === '1001').savedIn[0].slot, 1)
  const audit = await call(read, 'guardian_inspect', { ...target, view: 'audit' })

  assert.equal(audit.slots.length, 1)

  const solved = await call(read, 'build_design', {
    ...target,
    mode: 'armor',
    statGoals: { minimum: { Health: 140 } },
    exotic: 'Phoenix Protocol',
  })

  assert.equal(solved.metTargets, false)
  assert.ok(solved.selection.itemIds.includes('1012'))
  assert.ok(solved.gaps[0].shortBy > 0)

  const optimized = await call(read, 'build_design', {
    mode: 'compare',
    ...target,
    subclass: 'Solar',
    statGoals: { minimum: { Health: 90 } },
  })

  assert.equal(optimized.options[0].optimization.metTargets, true)
  const matching = await call(read, 'inventory_search', { perk: 'Frenzy', duplicatesOnly: true, locked: true, inLoadout: false })

  assert.deepEqual(
    matching.items.map((r) => r.itemId),
    ['1011'],
  )
  assert.equal((await call(read, 'inventory_search', { minStats: { Health: 25 } })).copies, 1)

  for (let i = 0; i < 2; i++) {
    const recent = await call(builder, 'inventory_search', { detail: 'recent' })

    assert.equal(recent.checkedAt, undefined)
  }

  const loot = await call(builder, 'loot_checkpoint')

  assert.equal(loot.baselineCreated, true)
  assert.equal(loot.items[0].sameDefinitionCopies, 2)
  assert.equal((await call(builder, 'loot_checkpoint')).baselineCreated, false)
  assert.equal((await call(read, 'loot_checkpoint')).baselineCreated, true)
  const rolls = await call(builder, 'inventory_search', { detail: 'ready', ...target, itemHashes: [501, 599] })

  assert.deepEqual(rolls.unownedHashes, [599])
  assert.equal(rolls.items[0].copies.length, 2)
  const hunt = { detail: 'ready', ...target, kind: 'weapon', itemHashes: [501] }
  const payload = await call(builder, 'inventory_search', { ...hunt, perk: 'explosive payload' })

  assert.equal(payload.totalDefinitions, 1)
  assert.deepEqual(
    payload.items[0].copies.map((c) => c.itemId),
    ['1011'],
  )
  assert.deepEqual(payload.items[0].copies[0].matchedPerks, ['Explosive Payload'])
  assert.equal((await call(builder, 'inventory_search', { ...hunt, perk: 'Incandescent' })).totalDefinitions, 0)
  assert.equal((await call(builder, 'inventory_search', { ...hunt, perk: 'Firefly' })).items[0].copies.length, 1)
  const abilities = await call(builder, 'inventory_search', { detail: 'sockets', ...target, itemId: '1009', socketIndex: 2 })
  const locked = abilities.options.find((o) => o.plugHash === 790664812)

  assert.equal(locked.canInsert, false)
  assert.deepEqual(locked.failureReasons, ['Not Yet Unlocked'])
  const weapons = await call(builder, 'inventory_search', { detail: 'ready', ...target, kind: 'weapon' })

  assert.equal(weapons.items.length, 4)
  assert.ok(weapons.items.every((group) => group.copies.every((item) => item.damage && !item.energy)))
  assert.equal(
    (await call(builder, 'inventory_search', { detail: 'sockets', itemId: '1011' })).sockets[1].current.name,
    'Explosive Payload',
  )

  const build = {
    ...target,
    slot: 2,
    itemIds: ['1013', '1012', '1010', '1003'],
    sockets: [
      { itemId: '1010', socketIndex: 0, plugHash: 302 },
      { itemId: '1012', socketIndex: 1, plugHash: 208 },
      { itemId: '1003', socketIndex: 1, plugHash: 111 },
    ],
  }

  const slots = (token) => call(token, 'guardian_inspect', { ...target, view: 'loadouts' })
  const equipped = async (token) => (await call(token, 'guardian_inspect', { ...target, view: 'equipped' })).items.map((r) => r.itemId)
  const layout = await call(read, 'guardian_inspect', { view: 'loadouts', ...target, layout: 'elementRows' })

  assert.equal(layout.length, 3)
  assert.equal(layout[1].position.column, 2)
  assert.equal((await slots(read))[1].position, undefined)
  const original = await equipped(builder)

  assert.equal(original.length, 9)
  assert.ok((await slots(full)).every((s) => !s.empty))
  assert.equal((await call(full, 'build_preview', { ...build })).status, 'blocked')
  assert.deepEqual(await equipped(full), original)
  assert.equal((await rpc(read, 'tools/list')).tools.length, 9)
  const forbidden = await rpc(read, 'tools/call', { name: 'loadout_save', arguments: { ...target, slot: 2 } })

  assert.ok(!forbidden || forbidden.isError)
  const preview = await call(builder, 'build_preview', { ...build, slot: undefined, firstEmpty: true })

  assert.deepEqual(preview.emptySlots, [2, 3])
  assert.deepEqual(preview.appearance, { name: 'Solar', color: 'Orange', icon: 'Solar' })
  assert.equal(preview.slot, 2)
  const approve = { ...target, planId: preview.planId, approved: true }

  assert.ok((await rpc(full, 'tools/call', { name: 'build_execute', arguments: approve })).isError)
  assert.deepEqual(await equipped(builder), original)
  const saved = await call(builder, 'build_execute', approve)

  assert.equal(saved.status, 'saved')
  assert.ok(saved.verification.matches)
  assert.equal(saved.readback.confirmedPlugs, 3)
  assert.equal(saved.outcome, 'confirmed')
  assert.equal((await call(builder, 'operation_status', { operationId: saved.operationId })).outcome, 'confirmed')
  assert.ok((await call(read, 'guardian_inspect', { view: 'presets' })).names.some((n) => n.label === 'Void'))
  assert.equal((await call(builder, 'build_execute', approve)).status, 'saved')
  assert.equal((await slots(builder))[1].empty, false)
  assert.ok(
    (await rpc(builder, 'tools/call', { name: 'loadout_save', arguments: { ...target, slot: 3, expectedSubclass: 'Void' } })).isError,
  )
  assert.equal((await slots(builder))[2].empty, true)
  const freshIdeas = await call(builder, 'build_design', { mode: 'compare', ...target, subclass: 'Solar', excludeSaved: true })

  assert.ok(freshIdeas.savedExotics.includes('Phoenix Protocol'))
  assert.ok(!freshIdeas.options.some((o) => o.anchor === 'Phoenix Protocol'))
  const beforeStyle = (await slots(builder))[1]
  const style = { ...target, slot: 2, appearance: { name: 'Support', color: 'Purple', icon: 'Void' } }

  assert.equal((await call(builder, 'loadout_style', style)).status, 'preview')
  assert.deepEqual((await slots(builder))[1], beforeStyle)
  assert.equal((await call(builder, 'loadout_style', { ...style, preview: false })).outcome, 'confirmed')
  assert.deepEqual((await slots(builder))[1].appearance, style.appearance)
  assert.deepEqual((await slots(builder))[1].itemIds, beforeStyle.itemIds)
  assert.equal((await slots(read))[1].empty, true)
  assert.deepEqual(await equipped(read), original)
  const refresh = await request('/token', form({ client_id, grant_type: 'refresh_token', refresh_token: builder.refresh_token, resource }))

  assert.equal(refresh.status, 200)
  const renewed = await refresh.json()

  assert.equal((await slots(renewed))[1].empty, false)
  await call(renewed, 'loadout_equip', { ...target, slot: 1 })
  assert.deepEqual((await equipped(renewed)).sort(), [...original].sort())
  assert.equal((await call(renewed, 'inventory_search', { detail: 'sockets', itemId: '1003' })).sockets[1].current.plugHash, 109)
  await call(renewed, 'loadout_equip', { ...target, slot: 2 })
  const expected = { itemIds: build.itemIds, sockets: build.sockets }

  assert.equal((await call(renewed, 'guardian_inspect', { view: 'verify', ...target, expected })).matches, true)
  assert.equal((await call(renewed, 'loadout_save', { ...target, slot: 3, expected })).savedSlot, 3)
  await call(renewed, 'gear_move', { ...target, destination: 'inventory', itemIds: ['1011'] })
  assert.ok((await call(renewed, 'gear_move', { destination: 'equipped', ...target, itemIds: ['1011'] })).success)
  assert.ok((await call(renewed, 'gear_move', { destination: 'equipped', ...target, itemIds: ['1009'], preview: false })).complete)

  const change = (plugHash) =>
    call(renewed, 'gear_configure', { ...target, preview: false, changes: [{ itemId: '1009', socketIndex: 2, plugHash }] })

  assert.equal((await change(790664812)).complete, false)
  assert.ok((await change(790664810)).complete)
  const demo = await login({ allowGear: 'on' })
  const setsToSave = [sets.options[0].selection, { ...target, itemIds: original, sockets: [] }]
  const batch = await call(demo, 'build_preview', { ...target, builds: setsToSave.slice(0, 1), nextBuilds: setsToSave.slice(1) })

  assert.deepEqual(batch.batches, [[2], [3]])
  assert.deepEqual(
    batch.preview.map((r) => r.slot),
    [2, 3],
  )
  assert.deepEqual(await equipped(demo), original)
  assert.ok(batch.preview[1].changes.some((c) => c.itemId === '1005' && c.plugHash === 1285086138))
  const batchId = batch.batchId

  const control = async (action) =>
    action === 'start'
      ? call(demo, 'build_execute', { batchId, approved: true, waitSeconds: 0 })
      : call(demo, 'operation_update', {
          batchId,
          action,
          waitSeconds: 0,
          revision: (await call(demo, 'operation_status', { batchId, full: true, waitSeconds: 0 })).outcome.run.id,
        })

  const progress = () => call(demo, 'operation_status', { batchId })

  assert.ok((await rpc(full, 'tools/call', { name: 'build_execute', arguments: { batchId, approved: true } })).isError)
  assert.deepEqual((await control('start')).monitoring, { batchId, waitSeconds: 18 })
  const brief = await control('start')

  assert.equal(brief.status, 'running')
  assert.equal(brief.builds, undefined)
  const detailed = await call(demo, 'operation_status', { batchId, waitSeconds: 0, full: true })

  assert.equal(detailed.builds.length, 2)
  assert.ok(JSON.stringify(brief).length < JSON.stringify(detailed).length)
  assert.ok((await rpc(demo, 'tools/call', { name: 'loadout_equip', arguments: { ...target, slot: 1 } })).isError)
  assert.equal((await control('pause')).status, 'paused')

  const competing = await Promise.all(
    [2, 3].map((slot) => call(demo, 'build_preview', { ...target, builds: [{ ...setsToSave[0], slot }] })),
  )

  assert.notEqual(competing[0].batchId, competing[1].batchId)
  const stillPaused = await progress()

  assert.equal(stillPaused.status, 'paused')
  assert.equal(stillPaused.batchId, batchId)

  for (const args of [
    { batchId: competing[0].batchId, approved: true },
    { batchId: competing[1].batchId, approved: false },
  ]) {
    assert.ok((await rpc(demo, 'tools/call', { name: 'build_execute', arguments: args })).isError)
  }

  assert.ok((await rpc(demo, 'tools/call', { name: 'loadout_save', arguments: { ...target, slot: 2 } })).isError)
  assert.equal((await control('resume')).status, 'running')
  const last = await progress()

  assert.equal(last.status, 'completed', JSON.stringify(last))
  assert.deepEqual(last.outcome.confirmedSlots, [2, 3])
  assert.ok(!last.monitoring)
  assert.equal(last.confirmed, 2)
  assert.equal(last.builds, undefined)
  const diagnostics = await call(demo, 'operation_status', { batchId, full: true })

  assert.ok(diagnostics.builds.every((e) => e.timing.SnapshotLoadout.calls === 1))
  assert.ok((await slots(demo)).every((s) => !s.empty))
  assert.deepEqual((await equipped(demo)).sort(), [...original].sort())
  assert.equal((await call(demo, 'inventory_search', { detail: 'sockets', itemId: '1005' })).sockets[1].current.plugHash, 1285086138)
  const cancelled = await login({ allowGear: 'on' })
  const cancelPreview = await call(cancelled, 'build_preview', { ...target, builds: setsToSave })

  const run = async (action) =>
    action === 'start'
      ? call(cancelled, 'build_execute', { batchId: cancelPreview.batchId, approved: true, waitSeconds: 0 })
      : call(cancelled, 'operation_update', {
          batchId: cancelPreview.batchId,
          action,
          waitSeconds: 0,
          revision: (await call(cancelled, 'operation_status', { batchId: cancelPreview.batchId, full: true, waitSeconds: 0 })).outcome.run
            .id,
        })

  await run('start')
  assert.equal((await run('cancel')).status, 'cancelled')
  const revoked = await login({ allowGear: 'on' })
  const revokedPreview = await call(revoked, 'build_preview', { ...target, builds: setsToSave })

  await call(revoked, 'build_execute', { batchId: revokedPreview.batchId, approved: true, waitSeconds: 0 })
  const revokeUrl = new URL((await (await request('/.well-known/oauth-authorization-server')).json()).revocation_endpoint)

  assert.equal(
    (await request(revokeUrl.pathname, form({ client_id, token: revoked.access_token, token_type_hint: 'access_token' }))).status,
    200,
  )
  await new Promise((resolve) => setTimeout(resolve, 800))
  assert.ok((await slots(cancelled))[1].empty)

  const restored = await (
    await request('/token', form({ client_id, grant_type: 'refresh_token', refresh_token: revoked.refresh_token, resource }))
  ).json()

  assert.equal((await call(restored, 'operation_status', { batchId: revokedPreview.batchId })).status, 'paused')
  assert.ok((await slots(restored))[1].empty)

  // A chat without the task extension gets a final result for short jobs in
  // the original call. The alarm must be able to run while that call waits.
  const legacy = await login({ allowGear: 'on' })
  const one = await call(legacy, 'build_preview', { ...target, builds: [setsToSave[0]] })
  const completed = await call(legacy, 'build_execute', { batchId: one.batchId, approved: true })

  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.outcome.confirmedSlots, [2])
  assert.ok(completed.outcome.verification[0].verifiedPlugs > 0)

  const modern = async (token, method, params = {}, tasks = true, headers = {}) => {
    const version = '2026-07-28'

    const _meta = {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': tasks
        ? { extensions: { 'io.modelcontextprotocol/tasks': {} }, ...(tasks === 'form' ? { elicitation: { form: {} } } : {}) }
        : {},
    }

    const name = params.name ?? params.taskId

    const res = await request(
      '/mcp',
      json(
        { jsonrpc: '2.0', id: 42, method, params: { ...params, _meta } },
        {
          Authorization: `Bearer ${token.access_token}`,
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': version,
          'Mcp-Method': method,
          ...(name ? { 'Mcp-Name': name } : {}),
          ...headers,
        },
      ),
    )

    const answer = await res.json()

    assert.equal(answer.id, 42)
    return answer
  }

  const chat = await login({ allowGear: 'on' })
  const info = (await modern(chat, 'server/discover')).result

  assert.ok(info.capabilities.extensions['io.modelcontextprotocol/tasks'])
  assert.equal(info.resultType, 'complete')
  const list = (await modern(chat, 'tools/list')).result.tools

  assert.equal(list.length, 16)
  assert.ok(list.every((t) => !t.execution))
  assert.equal((await modern(read, 'server/discover')).result.capabilities.extensions, undefined)

  const start = (id, revision) =>
    revision
      ? { name: 'operation_update', arguments: { batchId: id, action: 'resume', revision } }
      : { name: 'build_execute', arguments: { batchId: id, approved: true } }

  const previewArgs = { name: 'build_preview', arguments: { ...target, builds: [setsToSave[0]] } }
  const prepared = (await modern(chat, 'tools/call', previewArgs)).result

  assert.equal(prepared.resultType, 'complete')
  const id = JSON.parse(prepared.content[0].text).data.batchId

  assert.equal((await modern(chat, 'tools/call', start(id), true, { 'Mcp-Name': 'get_account' })).error.code, -32020)
  const job = (await modern(chat, 'tools/call', start(id))).result

  assert.equal(job.resultType, 'task')
  assert.equal(job.status, 'working')
  const handle = { taskId: job.taskId }

  assert.equal((await modern(chat, 'tasks/get', handle, false)).error.code, -32021)
  assert.equal((await modern(full, 'tasks/get', handle)).error.code, -32602)
  assert.equal((await modern(full, 'tasks/cancel', handle)).error.code, -32602)
  let finished

  for (let n = 0; n < 20; n++) {
    finished = (await modern(chat, 'tasks/get', handle)).result
    if (finished.status !== 'working') break
    await new Promise((resolve) => setTimeout(resolve, 400))
  }

  assert.equal(finished.status, 'completed', JSON.stringify(finished))
  assert.equal(finished.resultType, 'complete')
  assert.deepEqual(JSON.parse(finished.result.content[0].text).confirmedSlots, [2])
  assert.match(finished.result.content[1].text, /Sandbox/)
  const next = await call(chat, 'build_preview', { ...target, builds: [setsToSave[1]] })
  const plain = await modern(chat, 'tools/call', { name: 'operation_status', arguments: { batchId: next.batchId } }, false)

  assert.equal(plain.result.resultType, 'complete')
  assert.equal(JSON.parse(plain.result.content[0].text).status, 'preview')
  const paused = (await modern(chat, 'tools/call', start(next.batchId))).result

  await call(chat, 'operation_update', { batchId: next.batchId, action: 'pause', revision: paused.taskId })
  const earlier = { taskId: paused.taskId }
  const prompt = (await modern(chat, 'tasks/get', earlier, 'form')).result

  assert.equal(prompt.status, 'input_required')
  const key = `queue-${earlier.taskId}`
  const promptForm = prompt.inputRequests[key].params

  assert.deepEqual(promptForm.requestedSchema.properties.next.enum, ['Leave paused', 'Try again'])
  assert.match(promptForm.message, /Paused at slot .*try again or leave it paused/)
  const answer = { ...earlier, inputResponses: { [key]: { action: 'accept', content: { next: 'Try again' } } } }

  assert.equal((await modern(chat, 'tasks/update', answer, 'form')).result.resultType, 'complete')
  const recorded = (await modern(chat, 'tasks/get', earlier, 'form')).result

  assert.equal(JSON.parse(recorded.result.content[0].text).requestedAction, 'resume')
  assert.equal((await call(chat, 'operation_status', { batchId: next.batchId })).status, 'paused')
  const pauseResult = (await modern(chat, 'tasks/get', earlier)).result

  assert.equal(pauseResult.status, 'completed')
  assert.equal(pauseResult.result.isError, false)
  assert.equal(JSON.parse(pauseResult.result.content[0].text).status, 'paused')
  const resumed = (await modern(chat, 'tools/call', start(next.batchId, paused.taskId))).result

  assert.notEqual(paused.taskId, resumed.taskId)
  assert.equal((await modern(chat, 'tasks/update', answer, 'form')).error.code, -32602)
  await modern(chat, 'tasks/cancel', earlier)
  const latest = { taskId: resumed.taskId }

  assert.equal((await modern(chat, 'tasks/get', latest)).result.status, 'working')
  await call(chat, 'operation_update', { batchId: next.batchId, action: 'pause', revision: resumed.taskId })
  assert.equal((await modern(chat, 'tasks/get', latest, 'form')).result.status, 'input_required')
  assert.equal((await modern(chat, 'tasks/cancel', latest, 'form')).result.resultType, 'complete')
  assert.equal((await modern(chat, 'tasks/get', latest)).result.status, 'cancelled')
  assert.deepEqual((await modern(chat, 'tasks/get', handle)).result, finished)
  // Closing a prompt must never tell a client to discard the paused batch.
  const deferred = await call(chat, 'build_preview', { ...target, builds: [setsToSave[1]] })
  const active = (await modern(chat, 'tools/call', start(deferred.batchId), 'form')).result

  await call(chat, 'operation_update', { batchId: deferred.batchId, action: 'pause', revision: active.taskId })
  const dismissed = { taskId: active.taskId, inputResponses: { [`queue-${active.taskId}`]: { action: 'cancel' } } }

  assert.equal((await modern(chat, 'tasks/update', dismissed, 'form')).result.resultType, 'complete')
  const leave = (await modern(chat, 'tasks/get', { taskId: active.taskId }, 'form')).result
  const preference = JSON.parse(leave.result.content[0].text)

  assert.equal(preference.requestedAction, 'defer')
  assert.equal(preference.status, 'paused')
  assert.equal((await call(chat, 'operation_status', { batchId: deferred.batchId })).status, 'paused')
  assert.deepEqual(tested, new Set((await rpc(renewed, 'tools/list')).tools.map((tool) => tool.name)))
  const ns = await worker.getDurableObjectNamespace('PLAYER_STATE')
  const ops = ns.get(ns.idFromName('ops:tools:v1'))

  assert.equal((await ops.getUsage(30)).totals.calls, 0)
  assert.deepEqual(outbound, [])
})
