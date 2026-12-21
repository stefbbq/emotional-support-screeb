import { DAY_MS } from '../../shared/time.ts'

const RETENTION_DAYS = 7
const retentionMs = RETENTION_DAYS * DAY_MS
const MAX_SEEN_IDS = 12_000

export type LootState = {
  expiresAt: number
  checkedAt: number
  seen: string[]
  firstSeen: Record<string, number>
}

export const checkpoint = (owned: ReadonlyMap<string, unknown>, old: LootState | undefined, now: number, refresh: boolean) => {
  const previous = old && old.expiresAt > now ? old : undefined
  const seen = new Set(previous?.seen ?? [])

  const firstSeen = Object.fromEntries(
    Object.entries(previous?.firstSeen ?? {}).filter(([id, seenAt]) => owned.has(id) && seenAt > now - retentionMs),
  )

  let newCount = 0

  if (refresh && previous) {
    for (const id of owned.keys()) {
      if (!seen.has(id)) {
        firstSeen[id] = now
        newCount++
      }
    }
  }

  const baselineCreated = refresh && !previous

  const next = refresh
    ? {
        expiresAt: now + retentionMs,
        checkedAt: now,
        seen: [...[...seen].filter((id) => !owned.has(id)), ...owned.keys()].slice(-MAX_SEEN_IDS),
        firstSeen,
      }
    : undefined

  return { next, firstSeen, newCount, baselineCreated, checkedAt: refresh ? now : previous?.checkedAt, previousCheck: previous?.checkedAt }
}
