import { exotic } from '../../domain/inventory/inventory.ts'
import { excludedWeapon } from '../../domain/builds/ranking.ts'
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  WEAPON_SLOTS,
  artifactBucket,
  inventoryComponents,
  itemDefinition,
} from '../../domain/inventory/inventory.ts'
import { elementOf as subclassElement } from '../execution/loadouts.ts'
import { armorPlanner, isCrucible } from './armor.ts'
import { availableArtifact, disabledArtifact } from './artifact.ts'
import { type Request, type Scene, brief, kitSlots } from './buildCandidates.ts'
import { kitOptions } from './buildOptions.ts'
import { exoticAnchors, planAnchor } from './exoticAnchors.ts'
import { rateGear } from './gearRating.ts'
import { activeEffects, plugChoices, plugEffects } from './plugEffects.ts'
import { type Candidate, inventory } from './search.ts'
import { weaponKits } from './weaponKits.ts'
import { fold } from '../../shared/text.ts'
import { reachable as canReach } from './readiness.ts'
import { savedGear } from './savedGear.ts'

const MAX_ALTERNATIVES = 10
const MAX_REJECTED = 12
const CANDIDATES_PER_SLOT = 4

export const compareBuilds = async (client: BungieClient, membership: Membership, args: Request) => {
  const { characterId, goal, activity, equippedOnly } = args
  const aim = `${goal} ${activity ?? ''}`.toLowerCase()
  const allowArtifact = args.artifactMods !== false && !disabledArtifact(aim)

  const explosions =
    !isCrucible(aim) && /explosi|blow (stuff |things )?up|incandescent|firefly|dragonfly|chain reaction|voltshot|destabilizing/.test(aim)

  const preferExotic = /exotic (weapon|gun)/.test(aim)
  const preferNew = args.design?.variety || /(?:unique|different|unused|new) (?:guns|weapons)/.test(aim)

  const profile = await client.profile<GearProfile>(membership, [
    ...inventoryComponents,
    Component.CharacterLoadouts,
    Component.ItemInstances,
    Component.ItemStats,
    Component.ItemSockets,
    ...(args.statGoals || explosions ? [Component.ItemReusablePlugs] : []),
  ])

  const { rows, coverage } = args.design?.inventory ?? (await inventory(client, profile, { characterId }))
  const on = (r: Candidate) => r.characterId === characterId && r.location === 'equipped'

  const reachable = (r: Candidate) => !(equippedOnly && r.action === 'replace_on_source') && canReach(r)

  const subclasses = rows.filter((r) => r.kind === 'subclass' && r.characterId === characterId)
  const elementOf = (r: Candidate) => subclassElement(r.name)

  const sub = subclasses.find((r) =>
    !args.subclass || equippedOnly ? on(r) : [fold(r.name), fold(elementOf(r))].includes(fold(args.subclass)),
  )

  const { complete: saved, uses: savedIds } = savedGear(profile)
  const savedAnchors = new Set(rows.filter((r) => exotic(r) && r.kind === 'armor' && savedIds.has(r.itemId!)).map((r) => r.name))
  const artifact = profile.characterEquipment?.data?.[characterId]?.items.find((i) => i.bucketHash === artifactBucket)

  const context = {
    coverage,
    characterId,
    goal,
    activity,
    artifact: artifact?.itemInstanceId
      ? {
          itemId: artifact.itemInstanceId,
          name: rows.find((r) => r.itemId === artifact.itemInstanceId)?.name,
          sockets: profile.itemComponents?.sockets?.data?.[artifact.itemInstanceId]?.sockets.flatMap((s, socketIndex) =>
            s.isVisible === false ? [] : [{ socketIndex, plugHash: s.plugHash, enabled: s.isEnabled }],
          ),
          guidance: 'Include verified perk changes with the build. Show any replacements. Check perk conditions in the supplied effects.',
        }
      : undefined,
    savedExotics: saved && [...savedAnchors],
    inspected: 'Active rolls where reported. Mod changes use insertable standard sockets only. Preview to validate current gear.',
  }

  if (args.excludeSaved && !saved)
    return {
      ...context,
      options: [],
      reason: 'Saved loadouts are unavailable.',
    }
  if (!sub)
    return {
      ...context,
      options: [],
      reason: 'Requested subclass unavailable or unresolved.',
      available: subclasses.map(brief),
    }
  const element = elementOf(sub)
  const keep = (args.retain ?? []).map((id) => rows.find((r) => r.itemId === id))

  if (
    keep.some((r) => !r || !reachable(r) || (r.kind === 'subclass' && r !== sub)) ||
    new Set(keep.map((r) => r?.slot)).size !== keep.length
  ) {
    return { ...context, options: [], reason: 'Retained items must be accessible, class compatible and in distinct slots.' }
  }

  const artifactChoices =
    artifact?.itemInstanceId && !equippedOnly && allowArtifact
      ? await availableArtifact(client, membership, profile, characterId, artifact).catch(() => undefined)
      : undefined

  const fixed = new Map(keep.map((r) => [r!.slot, r!]))
  const pinned = (r: Candidate) => !fixed.has(r.slot) || fixed.get(r.slot) === r
  const profileSockets = profile.itemComponents?.sockets?.data ?? {}

  const [item, def] = await Promise.all([
    client.item<ItemDetails>(membership, sub.itemId!, [Component.ItemSockets, Component.ItemCommonData, Component.ItemReusablePlugs]),
    client.definition(itemDefinition, sub.itemHash),
  ])

  if (args.design && (!def || !item.sockets?.data))
    return {
      ...context,
      options: [],
      reason: `Subclass choices unavailable for ${sub.name}. Check this build individually.`,
    }
  const { subSockets, available } = await plugChoices(client, def, item, profile, characterId, args.design)
  const effect = await plugEffects(client, args, rows, coverage, profile, available)
  const active = activeEffects(rows, profile, effect)
  const savedGuns = new Set(rows.filter((r) => r.kind === 'weapon' && savedIds.has(r.itemId!)).map((r) => r.itemHash))
  const mode = isCrucible(aim) ? 'pvp' : /pve|grandmaster|raid|dungeon|nightfall|strike|boss/.test(aim) ? 'pve' : undefined
  const scene: Scene = { args, aim, mode, explosions, preferNew, preferExotic, profile, rows, coverage, element, effect, active, on }
  // Exclude before shortlist selection so ammo mix, artifact fit and variety cannot undo an avoidance.
  const excluded = excludedWeapon(args.avoid ?? [])

  const allowed = (r: Candidate) =>
    fixed.get(r.slot) === r || ((!args.excludeSaved || !savedIds.has(r.itemId!)) && (r.kind !== 'weapon' || !excluded(r)))

  if (equippedOnly && args.excludeSaved && rows.some((r) => on(r) && kitSlots.includes(r.slot) && !allowed(r)))
    return {
      ...context,
      options: [],
      reason: 'Equipped gear conflicts with saved gear exclusions.',
    }
  const rated = rateGear(scene, (r) => pinned(r) && allowed(r), savedGuns)
  const ranked = rated.filter((x) => reachable(x.r))
  const avoided = !equippedOnly && rows.some((r) => reachable(r) && !allowed(r))
  const rejected: { name?: string; reason: string }[] = []

  const alternatives = rated
    .filter((x) => !reachable(x.r) && (x.r.damage === element || exotic(x.r)))
    .slice(0, MAX_ALTERNATIVES)
    .map((x) => ({ ...brief(x.r), reasons: x.reasons }))

  const kits = weaponKits(ranked, args, preferExotic)
  const planMods = args.design?.planMods ?? armorPlanner(client, membership, profile, characterId)
  const options: Awaited<ReturnType<typeof kitOptions>> = []
  const used = new Set<string>()

  for (const anchor of exoticAnchors(ranked, args, savedAnchors)) {
    if (anchor && used.has(anchor.r.name!)) continue
    const name = anchor?.r.name ?? ''
    const plan = planAnchor(scene, { anchor, name, sub, subSockets, available, ranked, keep })

    if (plan.rejected) {
      rejected.push(plan.rejected)
      continue
    }

    const made = await kitOptions(scene, plan, { kits, keep, sub, artifact, artifactChoices, allowArtifact, planMods })

    if (!made.length) {
      if (plan.optimization?.gaps?.length) {
        const gaps = plan.optimization.gaps.map((g) => g.stat + ' short by ' + g.shortBy)

        rejected.push({ name, reason: 'No verified match for stat minimums. ' + gaps.join(', ') })
      }

      continue
    }

    options.push(...made)
    used.add(name)
    if (used.size >= args.limit || equippedOnly) break
  }

  return {
    ...context,
    element,
    mode,
    availableSubclasses: subclasses.map((s) => s.name),
    guidance:
      mode === 'pvp'
        ? 'Heuristic for this subclass. Use exact item types and trait activation conditions. General effect text does not establish Crucible-specific values or uptime. Check unchanged mods independently.'
        : undefined,
    options,
    rejected: rejected
      .sort((a, b) => Number(keep.some((k) => k?.name === b.name)) - Number(keep.some((k) => k?.name === a.name)))
      .slice(0, MAX_REJECTED),
    alternatives,
    inspectedCopies: rows.filter((r) => profileSockets[r.itemId!]).length,
    eligibleCopies: rows.length,
    comparison: kitSlots.slice(0, WEAPON_SLOTS).map((slot) => ({
      slot,
      ownedTypes: [...new Set(rows.filter((r) => r.slot === slot).map((r) => r.type || 'Unknown'))],
      reachableCopies: ranked.filter((x) => x.r.slot === slot).length,
      candidates: ranked
        .filter((x) => x.r.slot === slot)
        .slice(0, CANDIDATES_PER_SLOT)
        .map((x) => ({
          ...brief(x.r),
          reasons: x.reasons,
          traits: active
            .get(x.r)!
            .filter((p) => /trait|weapon perk/i.test(p.type))
            .map((p) => ({ name: p.name, effect: p.effect })),
        })),
    })),
    reason: options.length
      ? undefined
      : args.excludeSaved
        ? 'No verified complete kit after account-wide saved gear exclusions. Pin an exact exception or revise the request.'
        : avoided
          ? 'No complete kit found with the weapon exclusions. Check other requirements or explicitly pin an exception.'
          : 'No verified complete combination found. Check the retained items, blocked sources, unresolved effects and empty slots.',
  }
}
