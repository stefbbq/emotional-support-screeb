const retentionMs = 7 * 24 * 60 * 60_000

export type LootState = {
  expiresAt: number
  checkedAt: number
  seen: string[]
  firstSeen: Record<string, number>
}

export function checkpoint(owned: ReadonlyMap<string, unknown>, old: LootState | undefined, now: number, refresh: boolean) {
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
        seen: [...[...seen].filter((id) => !owned.has(id)), ...owned.keys()].slice(-12_000),
        firstSeen,
      }
    : undefined
  return { next, firstSeen, newCount, baselineCreated, checkedAt: refresh ? now : previous?.checkedAt, previousCheck: previous?.checkedAt }
}
