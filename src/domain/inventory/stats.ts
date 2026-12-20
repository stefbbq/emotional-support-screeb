import type { GearProfile } from './inventory.ts'

export const stats = ['Health', 'Grenade', 'Melee', 'Class', 'Super', 'Weapons'] as const
const names: Record<string, string> = {
  392767087: 'Health',
  1735777505: 'Grenade',
  4244567218: 'Melee',
  1943323491: 'Class',
  144602215: 'Super',
  2996146975: 'Weapons',
}

export function armorStats(profile: GearProfile, id: string, sample = false) {
  const raw = profile.itemComponents?.stats?.data?.[id]?.stats
  const points: Record<string, number> = {}
  for (const [hash, stat] of Object.entries(raw ?? {})) {
    const name = names[hash] ?? (sample && hash === '91' ? 'Health' : sample && hash === '92' ? 'Grenade' : undefined)
    if (name) points[name] = stat.value
  }
  return points
}
