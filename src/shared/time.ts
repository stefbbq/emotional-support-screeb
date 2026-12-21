export const SECOND_MS = 1000
export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

const ISO_DAY_LENGTH = 10
const ISO_MONTH_LENGTH = 7

// The UTC date (2026-01-31) and month (2026-01) of a timestamp.
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, ISO_DAY_LENGTH)
export const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, ISO_MONTH_LENGTH)
