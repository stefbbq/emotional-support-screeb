import scoring from '../../domain/scoring.json' with { type: 'json' }
import { type Preferences, coordinate } from '../../domain/builds/ranking.ts'
import { MAX_PREVIEW_BUILDS } from '../../domain/builds/validation.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type Brief, type Mode, openWorkspace, readBrief } from './designBrief.ts'
import { candidateMaker } from './designCandidate.ts'
import { searchSchools, validateSubmission } from './designSearch.ts'

export type { Brief, Mode }

const MAX_REJECT_REASONS = 3

export const design = async (base: BungieClient, m: Membership, characterId: string, briefs: Brief[], mode: Mode, saved: Preferences) => {
  const ws = await openWorkspace(base, m, characterId, briefs, mode, saved)
  const { ctx, coverage, priorUses, local, pool } = ws
  const gaps: { slot?: number; reason: string }[] = []

  const alternatives: ReturnType<typeof candidateMaker>['alternatives'] = []

  const candidates = async (b: Brief) => {
    const fail = (reason: string) => {
      gaps.push({ slot: b.slot, reason })
      return []
    }

    const plan = await readBrief(ws, b)

    if (plan.failed !== undefined) return fail(plan.failed)
    const maker = candidateMaker(ws, plan)

    if (mode === 'validate') {
      const checked = await validateSubmission(ws, plan, maker)

      return checked.failed === undefined ? checked.options : fail(checked.failed)
    }

    const results = await searchSchools(ws, plan, maker)
    const { rejects } = maker

    if (!results.length) {
      const alternative = maker.alternatives[0]

      if (alternative) {
        alternatives.push(alternative)
        return fail(alternative.issues.map(({ name, reason }) => name + ': ' + reason + '.').join(' '))
      }

      return fail([...rejects].slice(0, Math.max(MAX_REJECT_REASONS, plan.required.length)).join(' ') || 'No unlocked compatible subclass.')
    }

    // Prefer a ready alternative over an established recipe that needs infusion.
    // Required choices survive because they were pinned before this comparison.
    const minimum = Math.min(...results.map((r) => r.upgrades))
    const ready = results.filter((r) => r.upgrades === minimum)
    const established = ready.filter((r) => r.strategy)

    return (established.length ? established : ready).sort((a, b) => b.score - a.score)
  }

  const lists = []

  for (const b of briefs) {
    const options = await candidates(b)

    lists.push(options)

    // Feed provisional usage into later shortlists. The final search can
    // still revisit early choices when later builds have hard constraints.
    if (options.length) {
      const score = (o: (typeof options)[number]) =>
        o.score - o.models.reduce((n, h) => n + scoring.reuse.priorUse * (priorUses.get(h) ?? 0), 0)

      const selected = options.reduce((a, b) => (score(a) >= score(b) ? a : b))

      for (const name of selected.models) priorUses.set(name, (priorUses.get(name) ?? 0) + 1)
    }
  }

  const chosen = coordinate(lists, briefs[0].preferences?.variety ?? saved.variety ?? true)
  const seen = new Set<string>()
  const viable = lists.filter((l) => l.length)

  const options = chosen.map(
    ({ models, selection, score, changes: _changes, transfers: _transfers, artifact, upgrades: _upgrades, ...info }, i) => {
      const other = viable[i].find((o) => o.strategy && o.strategy.key !== info.strategy?.key)

      const comparison = other && {
        alternative: other.strategy!.exotic,
        role: other.strategy!.role,
        reason:
          other.score > score
            ? 'Variety across the collection'
            : info.strategy?.role === other.strategy!.role
              ? 'Owned gear and perk fit'
              : 'Role and gear fit for this goal',
      }

      const repeated = info.weapons.filter((_, i) => seen.has(models[i]))

      models.forEach((h) => seen.add(h))
      return {
        ...info,
        comparison,
        slot: selection.slot,
        fit: Math.round(score),
        repeated,
        artifact: briefs.length > 1 && typeof artifact === 'object' ? artifact.name : artifact,
        strategy: info.strategy && {
          exotic: info.strategy.exotic,
          role: info.strategy.role,
          loop: info.strategy.loop,
          fallback: info.strategy.fallback,
          requires: [...info.strategy.core, ...(info.strategy.weapon ? [`${info.strategy.weapon} weapon`] : [])],
          source: info.strategy.source,
        },
        source: info.strategy ? 'curated' : mode === 'validate' ? 'submitted' : 'generated',
      }
    },
  )

  const selections = chosen.map((c) => c.selection)

  return {
    mode,
    characterId,
    options,
    gaps,
    ...(gaps.length && { status: chosen.length ? 'partial' : 'blocked' }),
    ...(alternatives.length && {
      alternatives: alternatives.map((a) => ({
        ...a,
        next: 'Review the omitted choices and proposed selection separately. Preview the alternative and obtain approval before execution.',
      })),
    }),
    builds: selections.slice(0, MAX_PREVIEW_BUILDS),
    nextBuilds: selections.length > MAX_PREVIEW_BUILDS ? selections.slice(MAX_PREVIEW_BUILDS) : undefined,
    coverage: {
      ...coverage,
      complete: coverage.complete && !ctx.usage.omitted,
      detailReads: ctx.usage,
      ...(ctx.usage.omitted
        ? { warning: 'Some item details could not be verified within this read. Request a smaller group for extra checks.' }
        : {}),
    },
    artifacts: { reported: local.length, verified: pool.length },
    guidance:
      'Bounded heuristic fit, not DPS. Repeats preserve stronger available combinations. Check gaps and overwrite destinations before fresh preview. No changes made.',
  }
}
