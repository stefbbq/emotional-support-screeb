import { createHash } from 'node:crypto'

import {
  HTTP_BAD_REQUEST,
  HTTP_FORBIDDEN,
  HTTP_METHOD_NOT_ALLOWED,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_UNAUTHORIZED,
} from '../../shared/http.ts'
import { type QueueFeed, opsPaths, reportRanges } from '../../application/ops/contracts.ts'
import { type QueueMetrics, emptyMetrics, mergeMetrics, report } from '../../application/queue/metrics.ts'
import { reportPrefix } from '../../infrastructure/storage/metrics.ts'
import { type OnboardingEnv, type SiteAccount, readSiteAccount } from './onboarding.ts'

const headers = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const error = (status: number) => new Response(null, { status, headers })

export async function dashboardData(
  request: Request,
  env: OnboardingEnv & { OAUTH_KV: KVNamespace },
  authorized: (account: SiteAccount) => Promise<boolean>,
  usage: (days: number) => Promise<unknown>,
) {
  if (request.method !== 'GET') return error(HTTP_METHOD_NOT_ALLOWED)
  const origin = request.headers.get('Origin')
  if (origin && origin !== new URL(env.MCP_RESOURCE).origin) return error(HTTP_FORBIDDEN)
  const account = await readSiteAccount(request, env)
  if (!account?.primaryMembershipId || !/^\d{1,20}$/.test(account.primaryMembershipId)) return error(HTTP_UNAUTHORIZED)
  try {
    const digest = createHash('sha256').update(account.primaryMembershipId).digest('hex')
    if ((await env.OAUTH_KV.get('ops:dashboard:owner:v1')) !== digest) return error(HTTP_FORBIDDEN)
    if (!(await authorized(account))) return error(HTTP_UNAUTHORIZED)

    const url = new URL(request.url)
    if (url.pathname === opsPaths.usage) {
      const days = Number(url.searchParams.get('days') ?? '14')
      if (!reportRanges.some((range) => range === days)) return error(HTTP_BAD_REQUEST)
      return Response.json(await usage(days), { headers })
    }
    // The request can never select a KV key. A single bulk read covers all UI ranges.
    const now = Date.now()
    const dates = Array.from({ length: 30 }, (_, i) => new Date(now - (29 - i) * 86400000).toISOString().slice(0, 10))
    const rows = await env.OAUTH_KV.get<QueueMetrics>(
      dates.map((day) => reportPrefix + day),
      'json',
    )
    const days = dates.map((date) => {
      const row = rows.get(reportPrefix + date)
      return { date, metrics: row ? report(mergeMetrics(emptyMetrics(), row)) : null }
    })
    return Response.json({ asOf: new Date(now).toISOString(), days } satisfies QueueFeed, { headers })
  } catch {
    return error(HTTP_SERVICE_UNAVAILABLE)
  }
}
