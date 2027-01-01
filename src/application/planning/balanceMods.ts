import { modIndex } from '../../domain/progression/indexes.ts'
import { armorMod, type armorPlanner } from './armor.ts'
import type { Scene } from './buildCandidates.ts'
import type { AnchorPlan } from './exoticAnchors.ts'
import type { SocketChange } from './sockets.ts'

// Each stat trade spends surplus from the same kit. Start with the solver's
// fragment-adjusted totals, then replace its stat choices one piece at a time.
export const balanceMods = async (
  { args, profile, coverage }: Scene,
  { optimization, armor }: AnchorPlan,
  priority: string[],
  planMods: ReturnType<typeof armorPlanner>,
) => {
  const optimized = optimization?.selection?.sockets ?? []
  const fixed = args.design?.fixed ?? []
  const priorities = optimization?.priority?.flatMap((stat) => [stat + ' Mod', 'Minor ' + stat + ' Mod']) ?? []
  const wanted = [...new Set([...(args.design?.armorPriority ?? []), ...priorities, ...priority])]
  const auto = !args.equippedOnly && args.armorMods !== false && !coverage.catalogStale
  const totals = { ...optimization?.totals }
  const armorMods = []
  const adjustments: SocketChange[] = []
  const previous = (c: SocketChange) => profile.itemComponents?.sockets?.data?.[c.itemId]?.sockets[c.socketIndex]?.plugHash
  const pinned = (c: SocketChange) => fixed.some((f) => f.itemId === c.itemId && f.socketIndex === c.socketIndex)

  const meets = (points: Record<string, number>) =>
    Object.entries(args.statGoals?.minimum ?? {}).every(([stat, min]) => points[stat] >= min)

  const adjust = (points: Record<string, number>, from?: number | null, to?: number | null) => {
    const old = from && modIndex[from]
    const next = to && modIndex[to]

    if (old) points[old[0]] -= old[1]
    if (next) points[next[0]] += next[1]
  }

  if (optimization && !args.design) return { armorMods: [], adjustments: optimized, finalStats: optimization }

  if (optimization) {
    for (const c of optimized) if (pinned(c)) adjust(totals, c.plugHash, previous(c))
    for (const c of fixed) if (armor.some(({ r }) => r.itemId === c.itemId)) adjust(totals, previous(c), c.plugHash)
  }

  if (auto)
    for (const { r } of armor) {
      const planned = optimized.filter((c) => c.itemId === r.itemId && !pinned(c))
      const base = { ...totals }

      for (const c of planned) adjust(base, c.plugHash, previous(c))

      const eligible = (hash: number, socketIndex: number) => {
        if (!optimization || armorMod(hash)?.group !== 'general') return true
        const points = { ...base }

        adjust(points, previous({ itemId: r.itemId!, socketIndex, plugHash: hash }), hash)
        return meets(points)
      }

      let piece = await planMods(r, wanted, fixed, eligible)
      const trades = piece.changes.filter((c) => armorMod(c.plugHash)?.group === 'general')

      if (optimization && trades.length) {
        for (const c of trades) adjust(base, previous(c), c.plugHash)
        Object.assign(totals, base)
      } else if (planned.length) {
        // Item details can be incomplete even when a shared stat plug is known.
        // Reserve the solver's choice before filling combat sockets.
        piece = await planMods(r, wanted, [...fixed, ...planned])
        adjustments.push(...planned)
      }

      if (piece.energy.shortBy || ('after' in piece && piece.after > piece.capacity)) return
      armorMods.push(piece)
      for (const { itemId, socketIndex, plugHash } of piece.changes) adjustments.push({ itemId, socketIndex, plugHash })
    }

  if (optimization && !meets(totals)) return

  const finalStats = optimization?.selection
    ? {
        ...optimization,
        totals,
        gaps: [],
        metTargets: !optimization.missingSetPieces,
        selection: { ...optimization.selection, sockets: adjustments },
      }
    : optimization

  return { armorMods, adjustments, finalStats }
}
