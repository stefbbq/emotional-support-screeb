import { platform } from '../../application/usage/calls.ts'

export function clientHint(meta: Record<string, unknown> | undefined) {
  const info = meta?.['io.modelcontextprotocol/clientInfo'] as { name?: unknown } | undefined
  return platform(info?.name)
}

export async function toolFailed(response: Response) {
  if (!response.ok) return true
  const data = (await response.json()) as { error?: unknown; result?: { isError?: boolean } }
  return !!data.error || !data.result || data.result.isError === true
}
