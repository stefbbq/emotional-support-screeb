import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'

const site = 'https://emotional-support-screeb.stefbbq.workers.dev'
const resource = `${site}/mcp`
const callback = 'http://127.0.0.1:48347/callback'
const password = process.env.SCREEB_REVIEW_PASSWORD ?? readFileSync('.local/reviewer-password.txt', 'utf8')
const req = (path, init) => fetch(site + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) })

const post = (obj, headers = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(obj),
})

const form = (obj, headers = {}) => ({ method: 'POST', headers: { Origin: site, ...headers }, body: new URLSearchParams(obj) })

assert.ok(password.trim(), 'Reviewer password required')
const dashboard = await req('/dashboard/')

assert.equal(dashboard.status, 200)
assert.ok((await dashboard.text()).includes('Queue health'))
const anonymous = await req('/api/ops/queue')

assert.equal(anonymous.status, 401)
assert.equal((await req('/api/ops/usage?days=14')).status, 401)
assert.match(anonymous.headers.get('cache-control'), /no-store/)
console.log('Hosted dashboard available and anonymous reports denied.')
const guide = await req('/review')

assert.equal(guide.status, 200)
assert.ok((await guide.text()).includes('Reviewer sandbox'))

const reg = await req(
  '/register',
  post({
    client_name: 'Screeb reviewer smoke test',
    redirect_uris: [callback],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }),
)

assert.equal(reg.status, 201)
const { client_id } = await reg.json()
const verifier = randomBytes(32).toString('base64url')
const state = randomBytes(24).toString('base64url')

const params = new URLSearchParams({
  client_id,
  redirect_uri: callback,
  response_type: 'code',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  resource,
  scope: 'destiny.read',
  state,
})

const page = await req(`/authorize?${params}`)

assert.equal(page.status, 200)
const html = await page.text()

assert.ok(html.includes('Reviewer sandbox') && html.includes('Continue to Bungie'))
const handle = html.match(/name="handle" value="([^"]+)"/)[1]

const Cookie = page.headers
  .getSetCookie()
  .map((s) => s.split(';')[0])
  .join('; ')

const approved = await req('/authorize', form({ handle, username: 'reviewer', password, decision: 'review', allowGear: 'on' }, { Cookie }))

assert.equal(approved.status, 303)
const loc = new URL(approved.headers.get('Location'))

assert.equal(loc.origin + loc.pathname, callback)
assert.ok(loc.searchParams.get('state') === state)

const response = await req(
  '/token',
  form({
    client_id,
    grant_type: 'authorization_code',
    redirect_uri: callback,
    code: loc.searchParams.get('code'),
    code_verifier: verifier,
    resource,
  }),
)

assert.equal(response.status, 200)
const token = await response.json()

try {
  const rpc = async (method, params) => {
    const res = await req(
      '/mcp',
      post(
        { jsonrpc: '2.0', id: 1, method, params },
        { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json, text/event-stream' },
      ),
    )

    assert.equal(res.status, 200)
    const { result } = await res.json()

    return result
  }

  const call = async (name, args = {}) => {
    const result = await rpc('tools/call', { name, arguments: args })

    assert.equal(result.isError, undefined)
    assert.ok(result.content[1].text.includes('Sandbox simulation'))
    const payload = JSON.parse(result.content[0].text)

    assert.deepEqual(payload, result.structuredContent)
    return ['characters', 'loadouts'].includes(args.view) || (name === 'guardian_inspect' && !args.view) ? payload.data.items : payload.data
  }

  const expectedVersion = JSON.parse(readFileSync('package.json', 'utf8')).version

  const initialize = () =>
    rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Screeb smoke test', version: '1' } })

  let init = await initialize()

  // A freshly published Worker can take a few seconds to reach this edge.
  for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
    if (init.serverInfo.version === expectedVersion) break
    await new Promise((resolve) => setTimeout(resolve, delay))
    init = await initialize()
  }

  assert.equal(init.serverInfo.version, expectedVersion)
  assert.ok(init.instructions.includes('Reviewer sandbox'))
  const catalog = (await rpc('tools/list')).tools

  console.log(
    'Hosted version',
    init.serverInfo.version,
    'tools',
    catalog.length,
    catalog.filter((t) => t.name.includes('loadout')).map((t) => t.name),
  )
  assert.equal(catalog.length, 16)
  assert.equal((await call('guardian_inspect', { view: 'account' })).bungieName, 'Screeb Demo')
  assert.ok(catalog.every((t) => t.annotations.title))
  console.log('Unique tool titles', new Set(catalog.map((t) => t.annotations.title)).size)
  const [character] = await call('guardian_inspect')
  const target = { characterId: character.characterId }
  const outfit = await call('build_design', { ...target, mode: 'fashion', goal: 'space cowboy' })

  assert.equal(outfit.ready, true)
  assert.equal(outfit.outfit.helmet.ornament, 2014814167)
  assert.equal(outfit.outfit.legs.shader, 1335424935)
  const fashion = { ...target, pieces: { helmet: { shader: 2653012761 } } }
  const look = await call('build_design', { ...target, mode: 'fashion', outfit: fashion })

  assert.equal(look.changes.length, 1)
  assert.equal((await call('preferences_update', { action: 'save_outfit', outfit: { ...fashion, name: 'Example' } })).saved, 'Example')
  const worn = await call('gear_configure', { ...target, preview: false, outfit: { preset: 'Example' }, approval: look.approval })

  assert.equal(worn.complete, true)
  assert.equal((await call('build_design', { ...target, mode: 'fashion', outfit: { preset: 'Example' } })).changes.length, 0)
  await call('preferences_update', { action: 'delete_outfit', outfit: { name: 'Example' } })
  console.log('Hosted simulated fashion design, save, apply, readback and deletion passed.')

  assert.equal((await call('progress_guide', { focus: 'path', query: 'Xenology' })).currentStep, 1)
  assert.equal((await call('progress_guide', { focus: 'title' })).items[0].remaining, 1)
  assert.equal((await call('progress_guide', { focus: 'catalyst' })).items[0].counts[0].progress, 30)
  assert.equal((await call('progress_guide', { focus: 'weekly' })).items[0].status, 'incomplete')
  assert.equal((await call('inventory_search', { detail: 'rolls', itemId: '1011' })).total, 3)
  assert.equal((await call('build_design', { ...target, mode: 'armor', statGoals: { minimum: { Health: 140 } } })).metTargets, false)
  assert.equal((await call('guardian_inspect', { ...target, view: 'audit' })).slots.length, 1)
  assert.equal((await call('guardian_inspect', { view: 'loadouts', ...target, layout: 'elementRows' }))[0].position.element, 'Solar')
  assert.equal((await call('build_design', { mode: 'compare', ...target, activity: 'Crucible' })).mode, 'pvp')
  console.log('Hosted simulated discovery, armor and progression tests passed.')
  const choice = (await call('build_design', { mode: 'compare', ...target, goal: 'support', subclass: 'Solar' })).options[0]
  const designed = await call('build_design', { ...target, goal: 'Support', subclass: 'Solar' })

  assert.ok(designed.builds.length, JSON.stringify(designed.gaps))
  const checked = await call('build_design', { ...designed.builds[0], mode: 'validate' })

  assert.deepEqual(checked.builds, designed.builds)

  const group = await call('build_design', {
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
  console.log('Hosted simulated design, hand-built validation and collection passed.')
  assert.ok(choice.selection.sockets.length)

  const linked = await call('build_preview', {
    ...target,
    builds: [{ ...choice.selection, slot: 2 }],
    nextBuilds: [{ ...choice.selection, slot: 3 }],
  })

  assert.deepEqual(linked.batches, [[2], [3]])
  assert.equal(linked.preview[1].changes.length, 0)
  const preview = await call('build_preview', { ...target, builds: [{ ...choice.selection, slot: 2 }] })
  const batchId = preview.batchId

  assert.equal(preview.preview[0].slot, 2)
  let job = await call('build_execute', { batchId, approved: true })

  for (let n = 0; job.status === 'running' && n < 16; n++) {
    await new Promise((r) => setTimeout(r, 2000))
    job = await call('operation_status', { batchId })
  }

  assert.equal(job.status, 'completed')
  assert.equal(job.confirmed, 1)
  assert.equal((await call('guardian_inspect', { ...target, view: 'loadouts' }))[1].empty, false)
  console.log('Hosted simulated one-build queue confirmed one save.')

  const modern = async (method, params = {}) => {
    const v = '2026-07-28'

    const _meta = {
      'io.modelcontextprotocol/protocolVersion': v,
      'io.modelcontextprotocol/clientInfo': { name: 'Screeb demo', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} }, extensions: { 'io.modelcontextprotocol/tasks': {} } },
    }

    const name = params.taskId ?? params.name

    const response = await req(
      '/mcp',
      post(
        { jsonrpc: '2.0', id: 23, method, params: { ...params, _meta } },
        {
          Authorization: `Bearer ${token.access_token}`,
          Accept: 'application/json, text/event-stream',
          'Mcp-Method': method,
          'MCP-Protocol-Version': v,
          ...(name ? { 'Mcp-Name': name } : {}),
        },
      ),
    )

    assert.equal(response.status, 200)
    return (await response.json()).result
  }

  const details = await modern('server/discover')

  assert.ok(details.capabilities.extensions['io.modelcontextprotocol/tasks'])
  assert.equal((await modern('tools/list')).tools.length, 16)
  assert.ok(catalog.find((t) => t.name === 'operation_status').inputSchema.properties.full)
  const control = catalog.find((row) => row.name === 'operation_update')

  assert.ok(control.inputSchema.properties.action.enum.includes('revise'))
  assert.ok(control.inputSchema.properties.action.enum.includes('skip'))
  assert.ok(control.inputSchema.required.includes('revision'))
  const second = await call('build_preview', { ...target, builds: [{ ...choice.selection, slot: 3 }] })
  const handle = await modern('tools/call', { name: 'build_execute', arguments: { batchId: second.batchId, approved: true } })

  assert.equal(handle.resultType, 'task')
  let current = handle

  for (let n = 0; current.status === 'working' && n < 12; n++) {
    await new Promise((r) => setTimeout(r, current.pollIntervalMs))
    current = await modern('tasks/get', { taskId: handle.taskId })
  }

  assert.equal(current.status, 'completed')
  assert.ok(current.result.content[1].text.includes('Sandbox simulation'))
  assert.deepEqual(JSON.parse(current.result.content[0].text).confirmedSlots, [3])
  const stored = (await call('guardian_inspect', { view: 'loadouts', ...target, inspectSlot: 3 }))[2]

  assert.ok(stored.savedSockets.some((i) => i.reported && i.plugs.some((p) => p.kind === 'shader')))
  console.log('Hosted task completed with one verified simulated save and readable cosmetics.')
  const extra = await call('build_preview', { ...target, builds: [{ ...choice.selection, slot: 1, overwrite: true }] })
  const job3 = await modern('tools/call', { name: 'build_execute', arguments: { batchId: extra.batchId, approved: true } })
  const paused = await call('operation_update', { batchId: extra.batchId, action: 'pause', revision: job3.taskId })

  if (paused.status === 'paused') {
    const taskId = job3.taskId
    const prompt = await modern('tasks/get', { taskId })

    assert.equal(prompt.status, 'input_required')
    const key = `queue-${taskId}`

    assert.deepEqual(prompt.inputRequests[key].params.requestedSchema.properties.next.enum, ['Leave paused', 'Try again'])
    const reply = await modern('tasks/update', { taskId, inputResponses: { [key]: { action: 'cancel' } } })

    assert.equal(reply.resultType, 'complete')
    assert.equal((await call('operation_status', { batchId: extra.batchId, waitSeconds: 0 })).status, 'paused')
    await call('operation_update', { batchId: extra.batchId, action: 'cancel', revision: taskId })
    assert.equal((await modern('tasks/get', { taskId })).status, 'cancelled')
    console.log('Hosted demo prompt dismissal kept the queue paused. Explicit cancellation returned cancelled.')
  } else console.log('Demo finished before the extra pause check', paused.status)
} finally {
  const metadata = await (await req('/.well-known/oauth-authorization-server')).json()
  const endpoint = new URL(metadata.revocation_endpoint)

  assert.ok(endpoint.origin === site)
  const revoke = await req(endpoint.pathname, form({ client_id, token: token.refresh_token, token_type_hint: 'refresh_token' }))

  assert.ok(revoke.ok, 'Test grant revocation failed')
}
