import type { GearProfile } from './inventory.ts'
import hashes from './hashes.json' with { type: 'json' }

export const stats = ['Health', 'Grenade', 'Melee', 'Class', 'Super', 'Weapons'] as const
// The game stops counting a stat at this value.
export const MAX_STAT = 200
const names: Record<string, string> = hashes.stats

export const armorStats = (profile: GearProfile, id: string, sample = false) => {
  const raw = profile.itemComponents?.stats?.data?.[id]?.stats
  const points: Record<string, number> = {}

  for (const [hash, stat] of Object.entries(raw ?? {})) {
    const name = names[hash] ?? (sample && hash === '91' ? 'Health' : sample && hash === '92' ? 'Grenade' : undefined)

    if (name) points[name] = stat.value
  }

  return points
}
