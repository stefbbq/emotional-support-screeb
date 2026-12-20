import { toolNames } from '../../src/application/usage/calls.ts'
import type { UsageGroup, UsagePerson, UsageReport } from '../../src/application/ops/contracts.ts'
import type { Day } from './model.ts'

export type { UsageReport }
export type Group = UsageGroup
type Person = UsagePerson
const zero = () => ({ calls: 0, players: 0, ms: 0, errors: 0 })
export function allTools(data: UsageReport) {
  const rows = new Map(data.tools.map((row) => [row.name, row]))
  for (const name of toolNames) if (!rows.has(name)) rows.set(name, { name, ...zero() })
  return [...rows.values()]
}

export const region = (code: string) => (code === 'Unknown' ? code : (new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code))
export function sampleUsage(days: Day[]): UsageReport {
  const clients = ['Claude', 'ChatGPT', 'Claude Code', 'Codex', 'Gemini', 'Unknown']
  const places = ['US', 'CA', 'GB', 'DE', 'AU', 'Unknown', 'JP']
  const names = [
    'inventory_search',
    'guardian_inspect',
    'operation_status',
    'progress_guide',
    'build_design',
    'build_preview',
    'build_execute',
    'gear_move',
    'loadout_save',
    'gear_configure',
    'loadout_equip',
    'progress_guide',
  ]
  type Bucket = Map<string, Group & { ids: Set<number> }>
  const tools: Bucket = new Map(),
    platforms: Bucket = new Map(),
    countries: Bucket = new Map(),
    daily: Bucket = new Map()
  const people = new Map<number, Person>()
  const totals = zero()
  days.forEach(({ date }, i) => {
    for (let j = 0; j < 165 + ((i * 73) % 143); j++) {
      const id = (j * 97 + i * 5) % (48 + ((i * 13) % 47))
      const client = clients[Math.floor(6 * (id / 95) ** 2)]
      const place = places[Math.floor(7 * (((id * 41) % 95) / 95) ** 2)]
      const tool = j % 3 ? names[(i * 17 + j * 7) % names.length] : toolNames[(i + j * 13) % toolNames.length]
      const ms = 110 + ((id * 23 + j * 7) % 730) + (tool === 'get_build_queue' ? 8200 : 0)
      const failed = Number((i * 41 + j * 13) % 53 === 1)
      function add(table: Bucket, name: string) {
        const row = table.get(name) ?? { name, ...zero(), ids: new Set<number>() }
        row.ids.add(id)
        row.players = row.ids.size
        row.calls++
        row.errors += failed
        row.ms += ms
        table.set(name, row)
      }
      add(platforms, client)
      add(countries, place)
      add(tools, tool)
      add(daily, date)
      const player = people.get(id) ?? {
        label: ((id + 37) * 2809196673).toString(16).padStart(10, '0'),
        calls: 0,
        errors: 0,
        days: 0,
        lastDay: '',
        clients: client,
      }
      player.calls++
      player.errors += failed
      if (player.lastDay !== date) player.days++
      player.lastDay = date
      people.set(id, player)
      totals.calls++
      totals.errors += failed
      totals.ms += ms
    }
  })
  totals.players = people.size
  const rows = (b: Bucket) => [...b.values()].sort((a, b) => b.calls - a.calls)
  return {
    totals,
    platforms: rows(platforms),
    countries: rows(countries),
    tools: rows(tools),
    daily: rows(daily),
    people: [...people.values()].sort((a, b) => b.lastDay.localeCompare(a.lastDay) || b.calls - a.calls),
  }
}
