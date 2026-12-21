// Scores every item that could go in a build against the goal.
import { exotic } from '../../domain/inventory/inventory.ts'
import scoring from '../../domain/scoring.json' with { type: 'json' }
import { ownedPlugs, wishlistMatch } from '../../domain/loot/rolls.ts'
import { type Rated, type Scene, kitSlots } from './buildCandidates.ts'
import { readiness } from './readiness.ts'
import type { Candidate } from './search.ts'
import type { SocketChange } from './sockets.ts'

const { item: worth, armor: armorWorth } = scoring

export const rateGear = (scene: Scene, pinned: (r: Candidate) => boolean, savedGuns: Set<number>): Rated[] => {
  const { args, aim, mode, explosions, preferNew, profile, rows, coverage, element, effect, active, on } = scene
  const { equippedOnly } = args
  const survival = /surviv|safe|solo|grandmaster|endgame|heal/.test(aim)
  const boss = /boss|damage|dps|raid/.test(aim)

  const emphasis =
    mode === 'pvp'
      ? [
          /guardian|accuracy|handling|stability|target acquisition|flinch/i,
          /dodge|sprint|slide|movement|class ability/i,
          /overshield|restoration|frost armor|health/i,
        ]
      : [
          survival && /heal|devour|resist|restoration|overshield|cure/i,
          boss && /damage|precision|reload|weaken|super energy/i,
          (!boss || /grenade|fun|ability/.test(aim)) && /grenade|ability|recharge|energy|devour/i,
        ].filter((v): v is RegExp => !!v)

  const quality = args.design?.readiness ?? readiness(rows, profile)

  return rows
    .filter((r) => kitSlots.includes(r.slot) && (equippedOnly ? on(r) : pinned(r)))
    .map((r) => {
      const traits = active.get(r)!
      const reasons: string[] = []
      const perkChanges: SocketChange[] = []
      let score = (on(r) ? worth.equipped : 0) + (args.design?.rank(r) ?? 0)

      if (r.damage && r.damage === element) {
        score += mode === 'pvp' ? worth.elementPvp : worth.elementPve
        reasons.push(`${element} damage`)
      }

      const matches = traits.filter((t) => emphasis.some((pattern) => pattern.test(t.effect)))

      if (matches.length) {
        score += Math.min(worth.traitCap, matches.length) * worth.perTrait
        reasons.push(...matches.slice(0, worth.traitCap).map((t) => t.name))
      }

      if (exotic(r) && traits.some((t) => t.effect)) score += worth.exoticTrait

      if (r.kind === 'weapon' && !coverage.catalogStale) {
        const plugs = ownedPlugs(profile, r.itemId!).plugs
        const activePlugs = plugs.filter((p) => p.active)

        if (preferNew && !savedGuns.has(r.itemHash)) score += worth.notSaved

        if (explosions && !equippedOnly) {
          const wanted =
            /^(?:Enhanced )?(?:Incandescent|Firefly|Dragonfly|Chain Reaction|Voltshot|Destabilizing Rounds|Headstone|Hatchling)$/i

          const matches = plugs
            .flatMap((p) => {
              const name = effect(p.hash)?.name

              return name && wanted.test(name) ? [{ ...p, name }] : []
            })
            .sort(
              (a, b) =>
                Number(aim.includes(b.name.toLowerCase())) - Number(aim.includes(a.name.toLowerCase())) ||
                Number(b.active) - Number(a.active),
            )

          const chosen = new Set<number>()

          for (const p of matches) {
            if (chosen.has(p.index)) continue
            chosen.add(p.index)
            if (!p.active) perkChanges.push({ itemId: r.itemId!, socketIndex: p.index, plugHash: p.hash })
            score += aim.includes(p.name.toLowerCase()) ? worth.namedExplosion : worth.explosion
            reasons.push((p.active ? 'Active: ' : 'Select: ') + p.name)
          }
        }

        if (args.design) {
          const seen = new Set<number>()

          const picks = plugs
            .map((p) => ({ ...p, rank: args.design!.perkRank(effect(p.hash)?.name ?? '') }))
            .filter((p) => p.rank > 0)
            .sort((a, b) => b.rank - a.rank || Number(b.active) - Number(a.active))

          for (const p of picks) {
            if (seen.has(p.index)) continue
            seen.add(p.index)
            score += p.rank
            const prior = perkChanges.findIndex((c) => c.socketIndex === p.index)

            if (prior >= 0) perkChanges.splice(prior, 1)
            if (!p.active) perkChanges.push({ itemId: r.itemId!, socketIndex: p.index, plugHash: p.hash })
          }
        }

        const match = wishlistMatch(r.itemHash, activePlugs, mode)

        if (match) {
          score += Math.min(worth.wishlistCap, match.matches.length)
          reasons.push(`Active perks match a community wishlist (${match.mode}).`)
        }
      }

      if (r.kind === 'armor') {
        if (args.armorMods !== false && r.energy)
          score += Math.min(armorWorth.energyCap, r.energy.energyCapacity / armorWorth.energyPerPoint)
        const stats = Object.values(profile.itemComponents?.stats?.data?.[r.itemId!]?.stats ?? {})

        score += Math.min(armorWorth.statCap, stats.reduce((n, s) => n + s.value, 0) / armorWorth.statPerPoint)
      }

      const { gap, upgrade, legacy, penalty } = quality.get(r)!

      score -= penalty
      if (legacy) reasons.push('Armor 2.0')
      if (gap > scoring.readiness.warnGap) reasons.push(`Power is ${gap} below your highest available in this slot.`)
      return { r, score, reasons, perkChanges, upgrade }
    })
    .sort((a, b) => b.score - a.score)
}
