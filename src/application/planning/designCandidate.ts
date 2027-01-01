// Checks one complete kit for a request and describes it as an option.
import type { Selection } from '../execution/operations.ts'
import scoring from '../../domain/scoring.json' with { type: 'json' }
import { type Strategy, excludedWeapon, weaponModel } from '../../domain/builds/ranking.ts'
import { MAX_SOCKET_CHANGES } from '../../domain/builds/validation.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { occupied } from '../../domain/inventory/inventory.ts'
import { elementOf } from '../../domain/loadouts/style.ts'
import { chooseArtifact } from './artifact.ts'
import { type Plan, type Workspace, common, key, modName, named } from './designBrief.ts'
import { reachable } from './readiness.ts'
import type { Candidate } from './search.ts'
import type { SocketChange } from './sockets.ts'
import { normalize } from '../../shared/text.ts'

const worth = scoring.design

export type CandidateMaker = ReturnType<typeof candidateMaker>

export const candidateMaker = (ws: Workspace, plan: Plan) => {
  const { mode, byId, rows, quality, characterId, profile, pool, slots, coverage } = ws
  const { b, locked, pvp, required, preferred, artifact, skip, input, equipped, fallback } = plan

  const excluded = excludedWeapon(plan.prefs.avoid ?? [])

  const namesFor = (gear: Candidate[], sockets: SocketChange[]) => {
    const names = gear.flatMap((r) => [normalize(r.name), key(r)])
    const effects: string[] = []

    for (const r of gear) {
      const installed = profile.itemComponents?.sockets?.data?.[key(r)]?.sockets ?? []

      const hashes = installed.flatMap((s, i) =>
        s.isEnabled === false ? [] : [sockets.find((c) => c.itemId === key(r) && c.socketIndex === i)?.plugHash ?? s.plugHash],
      )

      hashes.push(...sockets.filter((c) => c.itemId === key(r)).map((c) => c.plugHash), r.intrinsicHash)

      for (const h of hashes)
        if (h) {
          names.push(normalize(modName(h) ?? fallback.get(h)))
          const plug = catalogPlug(h)

          if (plug) effects.push(`${plug.name} ${plug.effect}`)
        }
    }

    return { names, effects: effects.join(' ') }
  }

  const rejects = new Set<string>()
  const evidence = plan.unavailable

  const alternatives: {
    omitted: string[]
    issues: { name: string; reason: string }[]
    abilities: string[]
    gear: ReturnType<typeof common>[]
    selection: Selection
    warnings: string[]
  }[] = []

  const artifactNames = new Set(pool.flatMap((a) => a.sockets.flatMap((s) => [s.current, ...s.choices].map((p) => normalize(p?.name)))))
  const need = required.filter((n) => artifactNames.has(normalize(n)))
  const eligibleArtifacts = pool.filter((a) => !artifact || a.itemId === key(artifact))
  const artifactFits = new Map<string, ReturnType<typeof chooseArtifact>>()

  const artifactFor = (school: string | undefined, weapons: Candidate[], effects: string) => {
    const signature = JSON.stringify([school, weapons.map(key), effects])

    if (!artifactFits.has(signature))
      artifactFits.set(signature, chooseArtifact(eligibleArtifacts, school, weapons, pvp, effects, preferred, need))
    return artifactFits.get(signature)
  }

  const candidate = async (
    kit: Candidate[],
    sockets: SocketChange[],
    score: number,
    strategy?: Strategy,
    warnings: string[] = [],
    abilities: string[] = [],
  ) => {
    const effective = [...kit, ...equipped.filter((r) => !kit.some((k) => k.slot === r.slot) && r.kind !== 'artifact')]
    const school = elementOf(effective.find((r) => r.kind === 'subclass')?.name)
    const weapons = effective.filter((r) => r.kind === 'weapon')
    const savedReuse = effective.filter((r) => (r.kind === 'armor' || r.kind === 'weapon') && ws.savedGear.uses.has(key(r)))

    if (b.excludeSaved && savedReuse.some((r) => !plan.pins.includes(r))) {
      rejects.add('Equipped fallback would reuse saved gear.')
      return
    }

    if (mode !== 'validate' && weapons.some((r) => excluded(r) && !plan.pins.includes(r))) {
      rejects.add('An unpinned weapon violates the avoid list.')
      return
    }

    const { names, effects } = namesFor(effective, sockets)

    names.push(...abilities.map(normalize))

    if (
      strategy &&
      (strategy.core.some((n) => !names.includes(normalize(n))) || (strategy.weapon && !weapons.some((w) => w.damage === strategy.weapon)))
    ) {
      rejects.add(`${strategy.exotic} needs ${[...strategy.core, strategy.weapon].filter(Boolean).join(', ')}`)
      return
    }

    const pick = skip || mode === 'validate' || (artifact && locked) ? undefined : artifactFor(school, weapons, effects)
    const selected = [...kit]

    if (pick && (pick.score || artifact)) {
      const row = byId.get(pick.itemId)

      if (row && !selected.includes(row)) selected.push(row)
      sockets = [...sockets, ...pick.changes.map(({ socketIndex, plugHash }) => ({ itemId: pick.itemId, socketIndex, plugHash }))]
      names.push(normalize(pick.name), pick.itemId, ...pick.active.map((p) => normalize(p.name)))
      score += Math.min(worth.artifactCap, pick.score)
    } else if (artifact && !kit.includes(artifact)) {
      selected.push(artifact)
      names.push(...namesFor([artifact], sockets).names)
    }

    const missing = required.filter((n) => !names.includes(normalize(n)))

    // Installed requirements are part of the approved state even when no insert is needed.
    // Carry the exact instance and socket forward so later changes cannot go unnoticed.
    const must = new Set([...required, ...(mode === 'validate' ? [] : (strategy?.core ?? []))].map(normalize))

    if (must.size) {
      sockets = [...sockets]

      for (const row of new Set([...effective, ...selected])) {
        const itemId = key(row)
        const active = profile.itemComponents?.sockets?.data?.[itemId]?.sockets ?? []

        for (const [socketIndex, s] of active.entries()) {
          if (!s.plugHash || s.isEnabled === false || sockets.some((c) => c.itemId === itemId && c.socketIndex === socketIndex)) continue
          const name = normalize(modName(s.plugHash) ?? fallback.get(s.plugHash))

          if (!name || !must.has(name)) continue
          if (!selected.includes(row)) selected.push(row)
          sockets.push({ itemId, socketIndex, plugHash: s.plugHash })
        }
      }
    }

    if (sockets.length > MAX_SOCKET_CHANGES) {
      rejects.add('More than 60 socket changes')
      return
    }

    const unmet = preferred.filter((n) => !names.includes(normalize(n)))

    const display = unmet.map((n) => {
      const matches = rows.filter((r) => named(r, n) && reachable(r))
      const row = matches[0]

      if (!row) return n
      return matches.every((r) => quality.get(r)?.upgrade) ? `${row.name} (well below your other gear)` : row.name
    })

    const selection = {
      characterId,
      itemIds: selected.map(key),
      sockets,
      ...input,
    }

    if (missing.length) {
      const issues = missing.map((name) => {
        const notes = evidence.get(normalize(name))

        const reason = notes?.has('Eligible but unselected')
          ? 'Eligible but unselected'
          : notes?.size
            ? [...notes].join('. ')
            : 'No verified match found'

        rejects.add(name + ': ' + reason + '.')
        return { name, reason }
      })

      if (mode !== 'validate' && (!alternatives.length || missing.length < alternatives[0].omitted.length))
        alternatives[0] = { omitted: missing, issues, abilities, gear: selected.map(common), selection, warnings }
      return
    }

    const destination = b.slot && slots?.[b.slot - 1]

    if (b.slot && !destination) warnings.push('Destination not reported by Bungie. Verify before saving.')
    if (strategy?.role === 'support') warnings.push('Team benefit depends on allies using the shared effect.')
    if (unmet.length) warnings.push(`Could not fit ${display.join(', ')}. Kept required choices and compatible gear.`)

    const basis = [
      strategy?.role,
      ...weapons.filter((r) => r.damage === school).map((r) => `${r.name} matches ${school}`),
      ...sockets.filter((c) => weapons.some((w) => key(w) === c.itemId)).map((c) => modName(c.plugHash)),
    ].filter(Boolean)

    const armor = effective.filter((r) => r.kind === 'armor').map((r) => r.name)
    const transfers = selected.filter((r) => r.action === 'transfer' || r.action === 'replace_on_source')

    return {
      selection,
      strategy,
      school,
      basis,
      armor,
      armorIds: effective.filter((r) => r.kind === 'armor').map(key),
      score: score + Math.min(worth.preferredCap, worth.perPreferred * (preferred.length - unmet.length)),
      models: weapons.map(weaponModel),
      upgrades: kit.filter((r) => quality.get(r)?.upgrade).length,
      transfers: transfers.length,
      changes: sockets.length,
      swaps: transfers.map(common),
      overwriteNeeded: !!destination && occupied(destination),
      weapons: weapons.map((r) => r.name),
      abilities,
      unmet,
      savedReuse: savedReuse.map((r) => ({
        itemId: key(r),
        name: r.name,
        uses: ws.savedGear.uses.get(key(r)),
      })),
      warnings,
      artifact: pick?.score
        ? { name: pick.name, perks: pick.active, changes: pick.changes }
        : skip
          ? 'unchanged'
          : artifact
            ? 'explicit'
            : mode === 'validate'
              ? 'resolve at preview'
              : 'no verified improvement',
      confidence: coverage.complete && !warnings.length ? 'catalog and owned gear' : 'partial evidence',
    }
  }

  return { namesFor, artifactFor, candidate, rejects, alternatives, evidence }
}
