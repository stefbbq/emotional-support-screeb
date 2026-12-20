import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type ItemDetails, itemDefinition, occupied } from '../../domain/inventory/inventory.ts'
import { elementOf } from '../../domain/loadouts/style.ts'
import { reachable, readiness } from './readiness.ts'
import { type Preferences, type Strategy, coordinate, normalize, roleFit, strategies, weaponModel } from '../../domain/builds/ranking.ts'
import { skipArtifact, snapshot } from './snapshot.ts'
import { type Candidate } from './search.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { armorMod, armorPlanner, isCrucible } from './armor.ts'
import { compareBuilds, requirements } from './compare.ts'
import { chooseArtifact, disabledArtifact, localArtifacts } from './artifact.ts'
import { type SocketChange, socketChoices } from './sockets.ts'
import { planBuildSockets } from '../execution/change-sockets.ts'
import type { Goals } from './optimizer.ts'
import type { Selection } from '../execution/operations.ts'

export type Brief = Partial<Omit<Selection, 'characterId' | 'replacements'>> & {
  goal?: string
  subclass?: string
  role?: string
  fireteam?: string
  required?: string[]
  preferred?: string[]
  statGoals?: Goals
  preferences?: Preferences
  allowPrismatic?: boolean
}
export type Mode = 'design' | 'validate' | 'fill' | 'optimize'
const sameSocket = (a: SocketChange, b: SocketChange) => a.itemId === b.itemId && a.socketIndex === b.socketIndex
const exotic = (r: Candidate) => r.rarity === 'Exotic'
const key = (r: Candidate) => r.itemId!
const named = (r: Candidate, n: string) => [normalize(r.name), key(r)].includes(normalize(n))
const modName = (hash: number) => catalogPlug(hash)?.name || armorMod(hash)?.name
const policy = (b: Brief) => ({
  activity: b.activity,
  artifact: b.artifact,
  slot: b.slot,
  overwrite: b.overwrite ?? false,
  appearance: b.appearance,
})
const common = (r: Candidate) => ({ id: key(r), name: r.name, from: r.characterId ?? r.location, slot: r.slot })
type Context = Awaited<ReturnType<typeof snapshot>>

async function weaponMods(ctx: Context, m: Membership, id: string, weapons: Candidate[], wanted: string[], pvp: boolean) {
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
            ? 50
            : (pvp ? /targeting adjuster|quick access sling|counterbalance stock/i : /backup mag|quick access sling/i).test(plug.name)
              ? 5
              : 0
          return rank ? [{ rank, plugHash: c.plugHash }] : []
        })
        .sort((a, b) => b.rank - a.rank)
      if (ordered.length && ordered[0].plugHash !== s.plugHash) result.push({ itemId, socketIndex, plugHash: ordered[0].plugHash })
    }
  }
  return result
}

export async function design(base: BungieClient, m: Membership, characterId: string, briefs: Brief[], mode: Mode, saved: Preferences) {
  const ctx = await snapshot(
    base,
    m,
    characterId,
    undefined,
    briefs.some((b) => b.artifact !== 'keep' && !disabledArtifact(b.activity ?? b.goal)),
  )
  const { inventoryData, client, profile, pool } = ctx
  const { rows, coverage } = inventoryData
  const quality = readiness(rows, profile)
  const priorUses = new Map<string, number>()
  const cls = profile.characters!.data![characterId].classType
  const byId = new Map(rows.map((r) => [key(r), r]))
  const planMods = armorPlanner(client, m, profile, characterId)
  const local = localArtifacts(profile, characterId)
  const slots = profile.characterLoadouts?.data?.[characterId]?.loadouts
  const gaps: { slot?: number; reason: string }[] = []
  const candidates = async (b: Brief) => {
    const fail = (reason: string) => {
      gaps.push({ slot: b.slot, reason })
      return []
    }
    const locked = mode === 'fill' || mode === 'validate'
    const prefs = { ...saved, ...b.preferences }
    const aim = [b.goal, b.role, b.activity, b.fireteam].join(' ')
    const pvp = isCrucible(aim) || disabledArtifact(aim)
    const goal = [aim, pvp ? 'PvP' : 'PvE', !pvp && prefs.explosivePve ? 'explosive' : '', prefs.exoticWeapons ? 'exotic weapon' : ''].join(
      ' ',
    )
    const required = b.required ?? []
    const preferred = [
      ...(b.preferred ?? prefs.prefer ?? []),
      ...(pvp ? (prefs.pvp ?? []) : (prefs.pve ?? [])),
      ...(!locked ? (b.itemIds ?? []) : []),
      ...(!locked ? (b.sockets ?? []) : []).map((c) => modName(c.plugHash) ?? ''),
    ].filter(Boolean)
    const wanted = [...required, ...preferred]
    const fixed = locked ? (b.sockets ?? []) : []
    const ids = new Set(locked ? [...(b.itemIds ?? []), ...fixed.map((c) => c.itemId)] : [])
    const pins = [...ids].flatMap((id) => byId.get(id) ?? [])
    if (pins.length !== ids.size) return fail(`Missing or incompatible instance ${[...ids].filter((id) => !byId.has(id)).join(', ')}`)
    for (const n of required) {
      if (pins.some((r) => named(r, n))) continue
      const matches = rows.filter((r) => named(r, n))
      if (!matches.length) continue // Can also be an ability, perk or mod.
      if (mode === 'validate') return fail(`Required item absent from submission: ${n}`)
      const pick = matches
        .filter(reachable)
        .sort((a, b) => quality.get(a)!.penalty - quality.get(b)!.penalty || (b.power ?? 0) - (a.power ?? 0))[0]
      if (!pick) return fail(`Unavailable required item: ${n}`)
      pins.push(pick)
    }
    const blocked = pins.find((r) => !reachable(r))
    if (blocked) return fail(`Cannot move ${blocked.name} from ${blocked.location}`)
    if (
      new Set(pins.map((r) => r.slot)).size !== pins.length ||
      ['weapon', 'armor'].some((k) => pins.filter((r) => r.kind === k && exotic(r)).length > 1)
    )
      return fail(`Conflicting slots or Exotic limits: ${pins.map((r) => r.name).join(', ')}`)
    const sub = pins.find((r) => r.kind === 'subclass')
    const element = elementOf(b.subclass) ?? elementOf(sub?.name)
    if (b.subclass && (!elementOf(b.subclass) || (sub && elementOf(sub.name) !== element)))
      return fail(`Requested subclass conflicts with the supplied selection: ${b.subclass}`)
    const artifact = pins.find((r) => r.kind === 'artifact')
    const skip = skipArtifact({ itemIds: [], sockets: [], artifact: b.artifact, activity: aim })
    if (artifact && (skip || !local.some((a) => a.itemInstanceId === key(artifact))))
      return fail('Artifact disabled or on another character.')
    const input = { ...policy(b), ...(skip ? { artifact: 'keep' as const } : {}) }
    if (fixed.length) {
      const preview = await planBuildSockets(client, m, characterId, fixed, profile, pins.map(key))
      if (!preview.ready) return fail(preview.problems.map((p) => p.reason).join(' '))
      for (const c of fixed) {
        const detail = await client.item<ItemDetails>(m, c.itemId, [
          Component.ItemSockets,
          Component.ItemCommonData,
          Component.ItemReusablePlugs,
        ])
        const def = await client.definition(itemDefinition, byId.get(c.itemId)!.itemHash)
        if (
          !def ||
          detail.sockets?.data?.sockets[c.socketIndex]?.isEnabled === false ||
          !(await socketChoices(client, def, detail, profile, characterId, c.socketIndex, false)).some(
            (p) => p.plugHash === c.plugHash && p.canInsert && !p.failureIndexes?.length && p.source !== 'definition',
          )
        )
          return fail(`Locked or unverified socket ${c.socketIndex} on ${c.itemId}`)
      }
    }
    const equipped = rows.filter((r) => r.location === 'equipped' && r.characterId === characterId)
    const fallback = new Map<number, string>()
    if (mode === 'validate' || fixed.length) {
      const ability = sub ?? equipped.find((r) => r.kind === 'subclass')
      const unknown = new Set(
        [
          ...fixed.map((s) => s.plugHash),
          ...(ability ? (profile.itemComponents?.sockets?.data?.[key(ability)]?.sockets ?? []) : []).flatMap((s) =>
            s.plugHash ? [s.plugHash] : [],
          ),
        ].filter((h) => !modName(h)),
      )
      await Promise.all(
        [...unknown].slice(0, 24).map(async (h) => {
          const name = (await client.definition(itemDefinition, h))?.displayProperties?.name
          if (name) fallback.set(h, name)
        }),
      )
    }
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
    const artifactNames = new Set(pool.flatMap((a) => a.sockets.flatMap((s) => [s.current, ...s.choices].map((p) => normalize(p?.name)))))
    const need = required.filter((n) => artifactNames.has(normalize(n)))
    const eligibleArtifacts = pool.filter((a) => !artifact || a.itemId === key(artifact))
    const artifactFits = new Map<string, ReturnType<typeof chooseArtifact>>()
    function artifactFor(school: string | undefined, weapons: Candidate[], effects: string) {
      const signature = JSON.stringify([school, weapons.map(key), effects])
      if (!artifactFits.has(signature))
        artifactFits.set(signature, chooseArtifact(eligibleArtifacts, school, weapons, pvp, effects, preferred, need))
      return artifactFits.get(signature)
    }
    async function candidate(
      kit: Candidate[],
      sockets: SocketChange[],
      score: number,
      strategy?: Strategy,
      warnings: string[] = [],
      abilities: string[] = [],
    ) {
      const effective = [...kit, ...equipped.filter((r) => !kit.some((k) => k.slot === r.slot) && r.kind !== 'artifact')]
      const school = elementOf(effective.find((r) => r.kind === 'subclass')?.name)
      const weapons = effective.filter((r) => r.kind === 'weapon')
      const { names, effects } = namesFor(effective, sockets)
      names.push(...abilities.map(normalize))
      if (
        strategy &&
        (strategy.core.some((n) => !names.includes(normalize(n))) ||
          (strategy.weapon && !weapons.some((w) => w.damage === strategy.weapon)))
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
        score += Math.min(30, pick.score)
      } else if (artifact && !kit.includes(artifact)) {
        selected.push(artifact)
        names.push(...namesFor([artifact], sockets).names)
      }
      const missing = required.filter((n) => !names.includes(normalize(n)))
      if (missing.length) {
        rejects.add(`Missing, locked or incompatible: ${missing.join(', ')}`)
        return
      }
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
      if (sockets.length > 60) {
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
      const selection = { characterId, itemIds: selected.map(key), sockets, ...input }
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
        score: score + Math.min(40, 10 * (preferred.length - unmet.length)),
        models: weapons.map(weaponModel),
        upgrades: kit.filter((r) => quality.get(r)?.upgrade).length,
        transfers: transfers.length,
        changes: sockets.length,
        swaps: transfers.map(common),
        overwriteNeeded: !!destination && occupied(destination),
        weapons: weapons.map((r) => r.name),
        abilities,
        unmet,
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
    if (mode === 'validate') {
      if (new Set(b.itemIds).size !== (b.itemIds?.length ?? 0)) return fail('Duplicate item instance.')
      if (fixed.some((c) => !b.itemIds?.includes(c.itemId))) return fail('Include every socket owner in the submitted item IDs.')
      if (!pins.length) return fail('Supply gear or sockets to validate.')
      const effective = [...pins, ...equipped.filter((r) => !pins.some((p) => p.slot === r.slot))]
      const school = elementOf(effective.find((r) => r.kind === 'subclass')?.name) ?? ''
      if (element && school !== element) return fail('Submitted gear does not select the requested subclass.')
      if (['weapon', 'armor'].some((k) => effective.filter((r) => r.kind === k && exotic(r)).length > 1))
        return fail('The submitted kit leaves two Exotics equipped. Include a Legendary replacement or use fill.')
      const anchor = effective.find((r) => r.kind === 'armor' && exotic(r))
      const strategy = strategies(cls, school).find((s) => s.exotic === anchor?.name)
      const rules = anchor?.name && requirements[anchor.name]
      if (rules && !namesFor(effective, fixed).names.some((n) => new RegExp(rules.source, 'i').test(n)))
        return fail(`${anchor?.name} requires ${rules.source}`)
      const exact = await candidate(pins, fixed, 0, strategy)
      return exact ? [exact] : fail([...rejects].join(' '))
    }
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
          (recipe ? 100 + roleFit(recipe, aim, pvp) : 0) +
          (preferred.some((n) => named(r, n)) ? 42 : 0) -
          (!b.preferred?.some((n) => named(r, n)) && prefs.avoid?.some((n) => named(r, n)) ? 60 : 0)
        )
      }
      const perkRank = (n: string) =>
        required.some((v) => normalize(v) === normalize(n)) ? 400 : preferred.some((v) => normalize(v) === normalize(n)) ? 28 : 0
      const scoreKit = (weapons: Candidate[]) =>
        skip ? 0 : Math.min(20, artifactFor(school, weapons, namesFor(weapons, []).effects)?.score ?? 0)
      const variety = briefs.length > 1 && prefs.variety !== false
      const response = await compareBuilds(client, m, {
        characterId,
        goal,
        subclass: school,
        limit: 6,
        retain: pins.filter((r) => r.kind !== 'artifact').map(key),
        artifactMods: false,
        statGoals: b.statGoals,
        design: {
          inventory: inventoryData,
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
        if (option.optimization && !option.optimization.metTargets)
          warnings.push(
            `Stat or set targets unmet. ${(option.optimization.gaps ?? []).map((g) => `${g.stat} short by ${g.shortBy}`).join(', ')}`,
          )
        for (const piece of option.armorMods)
          if (piece.energy.generation === 'Armor 2.0')
            warnings.push(`${piece.slot} uses Armor 2.0. Compare replacements before spending resources.`)
        for (const piece of option.armorMods)
          if ('preferredIfMoreEnergy' in piece && piece.preferredIfMoreEnergy)
            warnings.push(`${piece.slot} needs ${piece.preferredIfMoreEnergy.shortBy} more energy. ${piece.preferredIfMoreEnergy.guidance}`)
        const result = await candidate(kit, changes, option.fit ?? 0, strategy, warnings, option.abilities)
        if (result) results.push(result)
      }
      if (!response.options.length) {
        for (const r of 'rejected' in response ? (response.rejected ?? []) : [])
          if (pins.some((p) => p.name === r.name)) rejects.add(`${r.name}: ${r.reason}`)
        rejects.add(response.reason ?? 'No compatible kit')
      }
    }
    if (!results.length) return fail([...rejects].slice(0, 3).join(' ') || 'No unlocked compatible subclass.')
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
      const score = (o: (typeof options)[number]) => o.score - o.models.reduce((n, h) => n + 24 * (priorUses.get(h) ?? 0), 0)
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
    builds: selections.slice(0, 10),
    nextBuilds: selections.length > 10 ? selections.slice(10) : undefined,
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
