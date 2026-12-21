import { createHash } from 'node:crypto'

import { siteOrigin } from '../../shared/runtime.ts'
import { DAY_MS, utcDay } from '../../shared/time.ts'
import {
  HTTP_BAD_REQUEST,
  HTTP_FORBIDDEN,
  HTTP_METHOD_NOT_ALLOWED,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_UNAUTHORIZED,
} from '../../shared/http.ts'
import { type QueueFeed, defaultRange, opsPaths, reportRanges } from '../../application/ops/contracts.ts'
import { type QueueMetrics, emptyMetrics, mergeMetrics, report } from '../../application/queue/metrics.ts'
import { reportPrefix } from '../../infrastructure/storage/metrics.ts'
import { type OnboardingEnv, type SiteAccount, readSiteAccount } from './onboarding.ts'

const REPORT_DAYS = 30

const headers = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const error = (status: number) => new Response(null, { status, headers })

export const dashboardData = async (
  request: Request,
  env: OnboardingEnv & { OAUTH_KV: KVNamespace },
  authorized: (account: SiteAccount) => Promise<boolean>,
  usage: (days: number) => Promise<unknown>,
) => {
  if (request.method !== 'GET') return error(HTTP_METHOD_NOT_ALLOWED)
  const origin = request.headers.get('Origin')

  if (origin && origin !== siteOrigin(env)) return error(HTTP_FORBIDDEN)
  const account = await readSiteAccount(request, env)

  if (!account?.primaryMembershipId || !/^\d{1,20}$/.test(account.primaryMembershipId)) return error(HTTP_UNAUTHORIZED)

  try {
    const digest = createHash('sha256').update(account.primaryMembershipId).digest('hex')

    if ((await env.OAUTH_KV.get('ops:dashboard:owner:v1')) !== digest) return error(HTTP_FORBIDDEN)
    if (!(await authorized(account))) return error(HTTP_UNAUTHORIZED)

    const url = new URL(request.url)

    if (url.pathname === opsPaths.usage) {
      const days = Number(url.searchParams.get('days') ?? defaultRange)

      if (!reportRanges.some((range) => range === days)) return error(HTTP_BAD_REQUEST)
      return Response.json(await usage(days), { headers })
    }

    // The request can never select a KV key. A single bulk read covers all UI ranges.
    const now = Date.now()
    const dates = Array.from({ length: REPORT_DAYS }, (_, i) => utcDay(now - (REPORT_DAYS - 1 - i) * DAY_MS))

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
