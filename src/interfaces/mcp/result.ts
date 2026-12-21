import { BungieRejection, BungieThrottle, PendingProfile } from '../../domain/game.ts'
import { Refusal } from '../../shared/refusal.ts'

const RETRY_AFTER_MS = 2_000

export type Result = { value: unknown } | { error: string; code: string }

// Keep application values intact. Only the public MCP boundary serializes JSON.
export const toolResult = async <T>(run: () => Promise<T>): Promise<Result> => {
  try {
    return { value: await run() }
  } catch (error) {
    if (error instanceof PendingProfile || error instanceof BungieThrottle)
      return {
        value: {
          status: 'waiting',
          reason: error.message,
          freshness: error instanceof PendingProfile ? error.details : undefined,
          retryAfterMs: error instanceof BungieThrottle ? error.retryAfterMs : RETRY_AFTER_MS,
        },
      }
    const message = error instanceof Error ? error.message : 'The Destiny request failed.'
    const code = error instanceof BungieRejection ? `BUNGIE_${error.code}` : error instanceof Refusal ? error.code : 'ACTION_FAILED'

    return { error: message, code }
  }
}
