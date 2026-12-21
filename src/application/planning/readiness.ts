import scoring from '../../domain/scoring.json' with { type: 'json' }
import type { GearProfile } from '../../domain/inventory/inventory.ts'
import type { Candidate } from './search.ts'
import { energyReport } from './energy.ts'

const cost = scoring.readiness

export const reachable = (row: Candidate) => {
  return row.action === 'replace_on_source' ? !!row.automaticReplacement : !['blocked', 'retrieve'].includes(row.action)
}

// Compare like slots on this account. Unreachable items and unknown Power cannot
// establish a baseline. A large gap is an upgrade warning, never a ban on a pin.
export const readiness = (rows: Candidate[], profile: GearProfile) => {
  const highest = new Map<string, number>()

  for (const r of rows) if (reachable(r) && r.power) highest.set(r.slot, Math.max(highest.get(r.slot) ?? 0, r.power))
  const result = new Map<Candidate, { gap: number; upgrade: boolean; legacy: boolean; penalty: number }>()

  for (const r of rows) {
    const gap = r.power ? Math.max(0, (highest.get(r.slot) ?? 0) - r.power) : 0
    const upgrade = gap > cost.upgradeGap

    const legacy =
      r.kind === 'armor' &&
      energyReport(r.energy, profile.itemComponents?.sockets?.data?.[r.itemId!]?.sockets, []).generation === 'Armor 2.0'

    // Larger than the combined strategy, Exotic and preference bonuses. Keep
    // moderate differences affordable when a perk makes the loop work.
    const penalty = (upgrade ? cost.upgradePenalty : 0) + Math.min(cost.gapCap, gap / cost.gapDivisor) + (legacy ? cost.legacy : 0)

    result.set(r, { gap, upgrade, legacy, penalty })
  }

  return result
}
