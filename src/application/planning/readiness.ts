import type { GearProfile } from '../../domain/inventory/inventory.ts'
import type { Candidate } from './search.ts'
import { energyReport } from './energy.ts'

export function reachable(row: Candidate) {
  return row.action === 'replace_on_source' ? !!row.automaticReplacement : !['blocked', 'retrieve'].includes(row.action)
}

// Compare like slots on this account. Unreachable items and unknown Power cannot
// establish a baseline. A large gap is an upgrade warning, never a ban on a pin.
export function readiness(rows: Candidate[], profile: GearProfile) {
  const highest = new Map<string, number>()
  for (const r of rows) if (reachable(r) && r.power) highest.set(r.slot, Math.max(highest.get(r.slot) ?? 0, r.power))
  const result = new Map<Candidate, { gap: number; upgrade: boolean; legacy: boolean; penalty: number }>()
  for (const r of rows) {
    const gap = r.power ? Math.max(0, (highest.get(r.slot) ?? 0) - r.power) : 0
    const upgrade = gap > 100
    const legacy =
      r.kind === 'armor' &&
      energyReport(r.energy, profile.itemComponents?.sockets?.data?.[r.itemId!]?.sockets, []).generation === 'Armor 2.0'
    // Larger than the combined strategy, Exotic and preference bonuses. Keep
    // moderate differences affordable when a perk makes the loop work.
    const penalty = (upgrade ? 300 : 0) + Math.min(30, gap / 8) + (legacy ? 18 : 0)
    result.set(r, { gap, upgrade, legacy, penalty })
  }
  return result
}
