import { MINUTE_MS } from '../../shared/time.ts'
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_OK, HTTP_UNSUPPORTED_MEDIA_TYPE } from '../../shared/http.ts'
import type { BatchTools } from '../../application/queue/batch.ts'
import type { receipt } from '../../application/queue/receipt.ts'

// The installed SDK implements the 2025 handshake. Adapt only the stateless
// 2026 envelope here, keeping a single SDK tool registry and validation path.
export const revision = '2026-07-28'
// JSON-RPC error codes, then the ones the MCP tasks extension adds.
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const HEADER_MISMATCH = -32020
const MISSING_CAPABILITY = -32021
const UNSUPPORTED_VERSION = -32022
const FAST_POLL_MS = 2_000
const SLOW_POLL_MS = 10_000
const DECISION_POLL_MS = 5_000
// A client name that is not plain ASCII arrives base64-encoded between these markers.
const ENCODED_PREFIX = '=?base64?'
const ENCODED_SUFFIX = '?='
const prefix = 'io.modelcontextprotocol/'
const extension = `${prefix}tasks`
const versions = [revision, '2025-11-25', '2025-06-18', '2025-03-26']

type Receipt = ReturnType<typeof receipt> & { awaitingChoice?: boolean; requestedAction?: string }
type Rpc = {
  jsonrpc: string
  id: number | string
  method: string
  params?: {
    clientInfo?: { name?: string }
    inputResponses?: Record<string, { action?: string; content?: { next?: string } }>
    name?: string
    taskId?: string
    arguments?: { action?: string }
    _meta?: Record<string, unknown>
  }
}

const taskResult = (outcome: Receipt, review: boolean, initial = false, forms = false) => {
  const run = outcome.run!
  const statusMessage = (review ? 'Sandbox simulation. ' : '') + outcome.message

  const fields = {
    resultType: initial ? 'task' : 'complete',
    taskId: run.id,
    statusMessage,
    createdAt: new Date(run.created).toISOString(),
    lastUpdatedAt: new Date(run.updated).toISOString(),
    ttlMs: outcome.expiresAt - run.created,
  }

  if (outcome.status === 'running')
    return { ...fields, status: 'working', pollIntervalMs: Date.now() - run.created < MINUTE_MS ? FAST_POLL_MS : SLOW_POLL_MS }
  if (outcome.status === 'cancelled') return { ...fields, status: 'cancelled' }

  if (forms && outcome.awaitingChoice && outcome.decision) {
    const decision = outcome.decision

    return {
      ...fields,
      status: 'input_required',
      pollIntervalMs: DECISION_POLL_MS,
      inputRequests: {
        [`queue-${run.id}`]: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: `${statusMessage} ${decision.question}`,
            requestedSchema: {
              type: 'object',
              properties: {
                next: {
                  type: 'string',
                  title: 'Next step',
                  enum: ['Leave paused', decision.vaultApproval ? 'Move and continue' : 'Try again'],
                },
              },
              required: ['next'],
            },
          },
        },
      },
    }
  }

  const { awaitingChoice: _awaitingChoice, ...result } = outcome

  const nextStep = outcome.requestedAction
    ? outcome.requestedAction === 'defer'
      ? 'Leave this collection paused. Do not cancel or resume it.'
      : outcome.requestedAction === 'approveVaultMoves'
        ? 'The player approved exactly the listed vault moves. Call operation_update with decision.vaultApproval. If anything changes, ask again.'
        : `The player selected ${
            outcome.requestedAction
          }. Use operation_update with this batch ID and decision revision. Get approval before starting any revised preview.`
    : outcome.decision?.question

  const content = [{ type: 'text', text: JSON.stringify({ ...result, nextStep }) }]

  if (review) content.push({ type: 'text', text: 'Sandbox simulation. No live gear was changed.' })
  return { ...fields, status: 'completed', result: { content, isError: false } }
}

const decodeName = (name: string | null) => {
  if (!name?.startsWith(ENCODED_PREFIX) || !name.endsWith(ENCODED_SUFFIX)) return name

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(name.slice(ENCODED_PREFIX.length, -ENCODED_SUFFIX.length)), (s) => s.charCodeAt(0)),
    )
  } catch {
    return null
  }
}

export const handleMcp = async (
  request: Request,
  batch: BatchTools,
  canWrite: boolean,
  review: boolean,
  dispatch: (request: Request, native: boolean, source?: Rpc | null) => Promise<Response>,
) => {
  const headers = request.headers
  const version = headers.get('mcp-protocol-version')
  const legacy = !version || versions.slice(1).includes(version)
  const rpc = await (legacy ? request.clone() : request).json<Rpc>().catch(() => null)

  if (
    legacy &&
    !rpc?.params?._meta?.[`${prefix}protocolVersion`] &&
    rpc?.method !== 'server/discover' &&
    !(typeof rpc?.method === 'string' && rpc.method.startsWith('tasks/'))
  )
    return dispatch(request, false, rpc)

  const json = (body: object, status = HTTP_OK) =>
    Response.json({ jsonrpc: '2.0', id: rpc?.id ?? null, ...body }, { status, headers: { 'Cache-Control': 'no-store' } })

  const fail = (code: number, message: string, status = HTTP_BAD_REQUEST, data?: unknown) =>
    json({ error: { code, message, data } }, status)

  if (!rpc || rpc.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof rpc.id) || typeof rpc.method !== 'string')
    return fail(INVALID_REQUEST, 'Invalid request')
  const { method, params } = rpc
  const meta = params?._meta
  const taskMethod = ['tasks/get', 'tasks/cancel', 'tasks/update'].includes(method)
  const name = taskMethod ? params?.taskId : method === 'tools/call' ? params?.name : null

  if (
    !version ||
    meta?.[`${prefix}protocolVersion`] !== version ||
    headers.get('mcp-method') !== method ||
    name === undefined ||
    decodeName(headers.get('mcp-name')) !== name
  )
    return fail(HEADER_MISMATCH, 'Missing or inconsistent MCP request headers')
  if (version !== revision)
    return fail(UNSUPPORTED_VERSION, 'Unsupported protocol version', HTTP_BAD_REQUEST, { supported: versions, requested: version })
  if (!headers.get('content-type')?.toLowerCase().startsWith('application/json'))
    return fail(INVALID_REQUEST, 'Expected JSON', HTTP_UNSUPPORTED_MEDIA_TYPE)

  const capabilities = meta[`${prefix}clientCapabilities`] as
    { extensions?: Record<string, unknown>; elicitation?: { form?: unknown } } | undefined

  const forms = !!capabilities?.elicitation?.form
  const support = capabilities?.extensions?.[extension]
  const native = !!support && typeof support === 'object' && !Array.isArray(support)

  if (taskMethod) {
    if (!native) return fail(MISSING_CAPABILITY, 'Missing required client capability', HTTP_BAD_REQUEST, { required: extension })
    if (!canWrite || typeof name !== 'string' || !/^[0-9a-f-]{36}$/.test(name)) return fail(INVALID_PARAMS, 'Unknown task')

    if (method === 'tasks/update') {
      const response = params?.inputResponses?.[`queue-${name}`]

      if (!forms || !response) return fail(INVALID_PARAMS, 'No matching queue decision.')

      const answer =
        response.action === 'accept'
          ? response.content?.next
          : response.action === 'decline' || response.action === 'cancel'
            ? 'defer'
            : undefined

      // Older clients may still have the previous form open. Never turn a
      // dismissal or a legacy cancel option into an instruction to cancel.
      const next =
        answer === 'Move and continue'
          ? 'approveVaultMoves'
          : answer === 'Try again' || answer === 'resume'
            ? 'resume'
            : ['defer', 'Leave paused', 'cancel'].includes(answer ?? '')
              ? 'defer'
              : undefined

      if (!next) return fail(INVALID_PARAMS, 'Invalid decision.')
      const saved = await batch.task(name, false, next).catch(() => undefined)

      if (!saved) return fail(INVALID_PARAMS, 'Unknown or expired decision.')
      return json({ result: { resultType: 'complete' } })
    }

    const outcome = await batch.task(name, method === 'tasks/cancel').catch(() => undefined)

    if (!outcome) return fail(INVALID_PARAMS, 'Unknown or expired task')
    return json({ result: method === 'tasks/cancel' ? { resultType: 'complete' } : taskResult(outcome, review, false, forms) })
  }

  if (!['server/discover', 'ping', 'tools/call', 'tools/list'].includes(method))
    return fail(METHOD_NOT_FOUND, 'Method not found', HTTP_NOT_FOUND)
  const discover = method === 'server/discover'

  const message = discover
    ? {
        jsonrpc: '2.0',
        id: rpc.id,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          clientInfo: { name: 'MCP discovery', version: '1' },
          capabilities: {},
        },
      }
    : rpc

  const res = await dispatch(
    new Request(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
    }),
    native,
    rpc,
  )

  if (!res.ok) return res

  const { result, error } = await res.json<{
    result: {
      content?: { text: string }[]
      isError?: boolean
      serverInfo?: unknown
      instructions?: string
      tools?: Record<string, unknown>[]
    }
    error?: unknown
  }>()

  if (error) return json({ error })
  if (discover)
    return json({
      result: {
        resultType: 'complete',
        supportedVersions: versions,
        capabilities: { tools: {}, ...(canWrite && { extensions: { [extension]: {} } }) },
        _meta: { [`${prefix}serverInfo`]: result.serverInfo },
        instructions: result.instructions,
      },
    })
  // The 2025 SDK's execution.taskSupport is specific to the older task protocol.
  if (method === 'tools/list') for (const tool of result.tools ?? []) delete tool.execution

  if (
    native &&
    method === 'tools/call' &&
    !result.isError &&
    (name === 'build_execute' || (name === 'operation_update' && params?.arguments?.action === 'resume'))
  ) {
    const outcome = JSON.parse(result.content![0].text).data.outcome as Receipt | undefined

    if (outcome?.run && outcome.status === 'running') return json({ result: taskResult(outcome, review, true) })
  }

  return json({ result: { ...result, resultType: 'complete' } })
}
