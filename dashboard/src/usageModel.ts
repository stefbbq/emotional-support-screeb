import { toolNames } from '../../src/application/usage/calls.ts'
import type { UsageGroup, UsageReport } from '../../src/application/ops/contracts.ts'

export type { UsageReport }
export type Group = UsageGroup
const zero = () => ({ calls: 0, players: 0, ms: 0, errors: 0 })

export const allTools = (data: UsageReport) => {
  const rows = new Map(data.tools.map((row) => [row.name, row]))

  for (const name of toolNames) if (!rows.has(name)) rows.set(name, { name, ...zero() })
  return [...rows.values()]
}

export const region = (code: string) => (code === 'Unknown' ? code : (new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code))
