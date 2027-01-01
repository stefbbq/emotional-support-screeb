// Finds the options for one request: checks a submitted kit as is, or searches each subclass for the best kits.
import { exotic } from '../../domain/inventory/inventory.ts'
import scoring from '../../domain/scoring.json' with { type: 'json' }
import { roleFit, strategies } from '../../domain/builds/ranking.ts'
import { Component } from '../../domain/components.ts'
import type { Membership } from '../../domain/game.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { type ItemDetails, itemDefinition } from '../../domain/inventory/inventory.ts'
import { elementOf } from '../../domain/loadouts/style.ts'
import { compareBuilds } from './compare.ts'
import { type Plan, type Workspace, failed, key, named, sameSocket } from './designBrief.ts'
import type { CandidateMaker } from './designCandidate.ts'
import { requirements } from './exoticAnchors.ts'
import type { Candidate } from './search.ts'
import type { snapshot } from './snapshot.ts'
import { type SocketChange, socketChoices } from './sockets.ts'
import { normalize } from '../../shared/text.ts'

const worth = scoring.design
const KITS_PER_SUBCLASS = 6

type Context = Awaited<ReturnType<typeof snapshot>>

const weaponMods = async (ctx: Context, m: Membership, id: string, weapons: Candidate[], wanted: string[], pvp: boolean) => {
  const result: SocketChange[] = []

  for (const r of weapons) {
    if (exotic(r)) continue
    const itemId = key(r)

    const [item, def] = await Promise.all([
      ctx.client.item<ItemDetails>(m, itemId, [Component.ItemSockets, Component.ItemCommonData, Component.ItemReusablePlugs]),
      ctx.client.definition(itemDefinition, r.itemHash),
    ])

    if (!def || item.item?.data?.itemInstanceId !== itemId) continue

    for (const [socketIndex, s] of (item.sockets?.data?.sockets ?? []).entries()) {
      if (!s.isEnabled || s.isVisible === false) continue
      const choices = await socketChoices(ctx.client, def, item, ctx.profile, id, socketIndex, false)

      const ordered = choices
        .flatMap((c) => {
          const plug = catalogPlug(c.plugHash)

          if (!plug || !/weapon mod/i.test(plug.type) || !c.canInsert || c.failureIndexes?.length || c.source === 'definition') return []

          const rank = wanted.includes(normalize(plug.name))
            ? worth.wantedMod
            : (pvp ? /targeting adjuster|quick access sling|counterbalance stock/i : /backup mag|quick access sling/i).test(plug.name)
              ? worth.usefulMod
              : 0

          return rank ? [{ rank, plugHash: c.plugHash }] : []
        })
        .sort((a, b) => b.rank - a.rank)

      if (ordered.length && ordered[0].plugHash !== s.plugHash) result.push({ itemId, socketIndex, plugHash: ordered[0].plugHash })
    }
  }

  return result
}

export const validateSubmission = async (ws: Workspace, plan: Plan, maker: CandidateMaker) => {
  const { cls } = ws
  const { b, fixed, pins, element, equipped } = plan
  const { namesFor, candidate, rejects } = maker

  if (new Set(b.itemIds).size !== (b.itemIds?.length ?? 0)) return failed('Duplicate item instance.')
  if (fixed.some((c) => !b.itemIds?.includes(c.itemId))) return failed('Include every socket owner in the submitted item IDs.')
  if (!pins.length) return failed('Supply gear or sockets to validate.')
  const effective = [...pins, ...equipped.filter((r) => !pins.some((p) => p.slot === r.slot))]
  const school = elementOf(effective.find((r) => r.kind === 'subclass')?.name) ?? ''

  if (element && school !== element) return failed('Submitted gear does not select the requested subclass.')
  if (['weapon', 'armor'].some((k) => effective.filter((r) => r.kind === k && exotic(r)).length > 1))
    return failed('The submitted kit leaves two Exotics equipped. Include a Legendary replacement or use fill.')
  const anchor = effective.find((r) => r.kind === 'armor' && exotic(r))
  const strategy = strategies(cls, school).find((s) => s.exotic === anchor?.name)
  const rules = anchor?.name && requirements[anchor.name]

  if (rules && !namesFor(effective, fixed).names.some((n) => new RegExp(rules.source, 'i').test(n)))
    return failed(`${anchor?.name} requires ${rules.source}`)
  const exact = await candidate(pins, fixed, 0, strategy)

  return exact ? { failed: undefined, options: [exact] } : failed([...rejects].join(' '))
}

export const searchSchools = async (ws: Workspace, plan: Plan, maker: CandidateMaker) => {
  const { ctx, m, characterId, briefs, inventoryData, client, rows, coverage, quality, priorUses, cls, byId, planMods } = ws
  const { b, prefs, aim, pvp, goal, required, preferred, wanted, fixed, pins, sub, element, skip } = plan
  const { namesFor, artifactFor, candidate, rejects } = maker
  const modChoices = new Map<string, SocketChange[]>()
  const results: NonNullable<Awaited<ReturnType<typeof candidate>>>[] = []

  const schools = [
    ...new Set(
      rows
        .filter((r) => r.kind === 'subclass' && r.characterId === characterId)
        .map((r) => elementOf(r.name))
        .filter((s): s is string => !!s && (!element || element === s || (!sub && b.allowPrismatic === true && s === 'Prismatic'))),
    ),
  ]

  for (const school of schools) {
    const current = strategies(cls, school)
    const recipes = coverage.catalogStale ? [] : current

    // Supply a real source of ability kills for Sunspots when available.
    const defaults: Record<string, string[]> = {
      Solar: ['Throwing Hammer', 'Roaring Flames', 'Solar Grenade', 'Ember of Torches', 'Ember of Empyrean'],
      Arc: ['Spark of Resistance', 'Spark of Shock', 'Pulse Grenade'],
      Void: ['Echo of Starvation', 'Echo of Persistence', 'Echo of Remnants', 'Vortex Grenade'],
      Strand: ['Thread of Warding', 'Thread of Generation', 'Thread of Continuity'],
      Stasis: ['Whisper of Shards', 'Whisper of Fissures', 'Whisper of Chains'],
      Prismatic: ['Facet of Protection', 'Facet of Purpose', 'Facet of Courage'],
    }

    const desired = new Map(recipes.map((r) => [r.exotic, [...required, ...r.core, ...preferred, ...(defaults[school] ?? [])]]))

    desired.set('', [...wanted, ...(defaults[school] ?? [])])

    const rank = (r: Candidate) => {
      const recipe = recipes.find((s) => s.exotic === r.name)

      return (
        (prefs.variety && ws.savedGear.uses.has(key(r)) ? -scoring.reuse.priorUse : 0) +
        (recipe ? worth.recipe + roleFit(recipe, aim, pvp) : 0) +
        (preferred.some((n) => named(r, n)) ? worth.preferredItem : 0) -
        (!b.preferred?.some((n) => named(r, n)) && prefs.avoid?.some((n) => named(r, n)) ? worth.avoidedItem : 0)
      )
    }

    const perkRank = (n: string) =>
      required.some((v) => normalize(v) === normalize(n))
        ? worth.requiredPerk
        : preferred.some((v) => normalize(v) === normalize(n))
          ? worth.preferredPerk
          : 0

    const scoreKit = (weapons: Candidate[]) =>
      skip ? 0 : Math.min(worth.kitArtifactCap, artifactFor(school, weapons, namesFor(weapons, []).effects)?.score ?? 0)

    const variety = prefs.variety ?? briefs.length > 1

    const response = await compareBuilds(client, m, {
      characterId,
      goal,
      subclass: school,
      limit: KITS_PER_SUBCLASS,
      retain: pins.filter((r) => r.kind !== 'artifact').map(key),
      avoid: prefs.avoid,
      excludeSaved: b.excludeSaved,
      armorMods: b.armorMods,
      artifactMods: false,
      statGoals: b.statGoals,
      design: {
        inventory: inventoryData,
        required,
        evidence: maker.evidence,
        desired,
        rank,
        perkRank,
        armorPriority: wanted,
        fixed,
        readiness: quality,
        variety,
        priorUses,
        scoreKit,
        planMods,
      },
    })

    for (const option of response.options) {
      const strategy = recipes.find((s) => s.exotic === option.anchor)

      if (!strategy && current.some((r) => r.exotic === option.anchor)) {
        rejects.add(`Waiting for updated game definitions for ${option.anchor}`)
        continue
      }

      const kit = option.selection.itemIds.map((id) => byId.get(id)!)
      const guns = kit.filter((r) => r.kind === 'weapon')
      const signature = guns.map(key).join('/')
      let mods = modChoices.get(signature)

      if (!mods) {
        mods = await weaponMods(ctx, m, characterId, guns, wanted.map(normalize), pvp)
        modChoices.set(signature, mods)
      }

      const changes = [...fixed]

      for (const change of [...option.selection.sockets, ...mods]) if (!changes.some((c) => sameSocket(change, c))) changes.push(change)
      const warnings = option.warnings.filter((w): w is string => !!w)

      if (option.optimization && !option.optimization.metTargets) {
        rejects.add(
          'No verified match for stat or set minimums. ' +
            (option.optimization.gaps ?? []).map((g) => g.stat + ' short by ' + g.shortBy).join(', '),
        )
        continue
      }

      for (const piece of option.armorMods) {
        if ('skipped' in piece) warnings.push(piece.slot + ': ' + piece.skipped)
        if ('empty' in piece && piece.empty.length)
          warnings.push(
            piece.slot +
              ' sockets ' +
              piece.empty.join(', ') +
              ': no verified preferred mod fit within the energy budget and fixed choices.',
          )
      }

      for (const piece of option.armorMods)
        if (piece.energy.generation === 'Armor 2.0')
          warnings.push(`${piece.slot} uses Armor 2.0. Compare replacements before spending resources.`)
      for (const piece of option.armorMods)
        if ('preferredIfMoreEnergy' in piece && piece.preferredIfMoreEnergy)
          warnings.push(
            `Optional upgrade for ${piece.slot} needs ${piece.preferredIfMoreEnergy.shortBy} more energy. ${piece.preferredIfMoreEnergy.guidance}`,
          )
      const result = await candidate(kit, changes, option.fit ?? 0, strategy, warnings, option.abilities)

      if (result) results.push(result)
    }

    if (!response.options.length) {
      for (const r of 'rejected' in response ? (response.rejected ?? []) : [])
        if (pins.some((p) => p.name === r.name) || r.reason.startsWith('No verified match for stat'))
          rejects.add(r.name ? `${r.name}: ${r.reason}` : r.reason)
      rejects.add(response.reason ?? 'No compatible kit')
    }
  }

  return results
}
