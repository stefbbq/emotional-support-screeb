import { opsPaths, type QueueFeed, type UsageReport } from '../../src/application/ops/contracts.ts';

// Signed out, or signed in with an account that is not the operator.
export type Access = 'locked' | 'denied';
export class AccessDenied extends Error {
  constructor(readonly access: Access) { super('Access denied'); }
}

async function read<T>(path: string, cancel?: AbortSignal) {
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(path, { cache: 'no-store', signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout });
  if (response.status === 401 || response.status === 403) throw new AccessDenied(response.status === 401 ? 'locked' : 'denied');
  if (!response.ok) throw Error('Reports unavailable');
  return await response.json() as T;
}

export async function queueFeed() {
  const feed = await read<QueueFeed>(opsPaths.queue);
  if (!feed.days?.length) throw Error('Reports unavailable');
  return feed;
}

export const usageReport = (days: number, cancel: AbortSignal) => read<UsageReport>(`${opsPaths.usage}?days=${days}`, cancel);
