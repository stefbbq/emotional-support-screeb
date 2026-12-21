import { type QueueFeed, type UsageReport, opsPaths } from '../../src/application/ops/contracts.ts'

const REQUEST_TIMEOUT_MS = 12_000
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403

// Signed out, or signed in with an account that is not the operator.
export type Access = 'locked' | 'denied'
export class AccessDenied extends Error {
  constructor(readonly access: Access) {
    super('Access denied')
  }
}

const read = async <T>(path: string, cancel?: AbortSignal) => {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(path, { cache: 'no-store', signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout })

  if (response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN)
    throw new AccessDenied(response.status === HTTP_UNAUTHORIZED ? 'locked' : 'denied')
  if (!response.ok) throw Error('Reports unavailable')
  return (await response.json()) as T
}

export const queueFeed = async () => {
  const feed = await read<QueueFeed>(opsPaths.queue)

  if (!feed.days?.length) throw Error('Reports unavailable')
  return feed
}

export const usageReport = (days: number, cancel: AbortSignal) => read<UsageReport>(`${opsPaths.usage}?days=${days}`, cancel)
