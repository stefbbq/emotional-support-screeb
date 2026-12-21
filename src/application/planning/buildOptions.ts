// Turns one anchor plan and the weapon kits into the complete builds a comparison offers.
import { exotic } from '../../domain/inventory/inventory.ts'
import { type availableArtifact, matchArtifact } from './artifact.ts'
import { type armorPlanner, preferences } from './armor.ts'
import { type Kit, type Scene, brief, kitSlots } from './buildCandidates.ts'
import type { AnchorPlan } from './exoticAnchors.ts'
import { armorTradeoffs } from './optimizer.ts'
import type { Candidate } from './search.ts'
import type { SocketChange } from './sockets.ts'

export const kitOptions = async (
  scene: Scene,
  plan: AnchorPlan,
  p: {
    kits: Kit[]
    keep: (Candidate | undefined)[]
    sub: Candidate
    artifact?: { itemInstanceId?: string }
    artifactChoices?: Awaited<ReturnType<typeof availableArtifact>>
    allowArtifact: boolean
    planMods: ReturnType<typeof armorPlanner>
  },
) => {
  const { args, aim, mode, preferExotic, profile, coverage, element, active } = scene
  const { anchor, name, desired, selected, abilities, intrinsic, required, offElement, optimization, armor } = plan
  const { kits, keep, sub, artifact, artifactChoices, allowArtifact, planMods } = p
  const { characterId, equippedOnly } = args
  const options = []

  for (const { set: best, score: bestScore } of kits) {
    const sockets: SocketChange[] = [...best.flatMap((x) => x.perkChanges), ...abilities]
    const set = [...best, ...armor]

    if (keep.some((r) => r !== sub && !set.some((x) => x.r === r))) continue
    const missingSlots = kitSlots.filter((slot) => !set.some((x) => x.r.slot === slot))

    if (missingSlots.length && !equippedOnly) continue
    const loop = [...(intrinsic ? [intrinsic] : []), ...selected].filter((p) => p.effect)
    const guide = (pattern: RegExp) => loop.filter((p) => pattern.test(p.effect)).map((p) => p.name)
    const itemIds = [...set.map((x) => x.r.itemId!), sub.itemId!]

    const artifactMods = artifactChoices
      ? matchArtifact(
          artifactChoices,
          element,
          best.map((x) => x.r),
          mode === 'pvp',
        )
      : []

    if (artifactChoices && artifactMods.length) {
      itemIds.push(artifactChoices.itemId)
      for (const { socketIndex, plugHash } of artifactMods) sockets.push({ itemId: artifactChoices.itemId, socketIndex, plugHash })
    }

    const primary =
      best.find((x) => x.r.ammo === 'Primary' && x.r.damage === element) ??
      best.find((x) => x.r.ammo === 'Primary') ??
      best.find((x) => x.r.slot === 'energy')

    const priority = preferences(
      `${aim} ${intrinsic?.effect ?? ''}`,
      primary?.r.damage,
      best.find((x) => x.r.slot === 'power')?.r.damage,
      best.find((x) => x.r.ammo === 'Special')?.r.damage,
      mode === 'pvp',
    )

    if (optimization?.selection) sockets.push(...optimization.selection.sockets)

    const armorMods =
      optimization || equippedOnly || args.armorMods === false || coverage.catalogStale
        ? []
        : await Promise.all(armor.map((x) => planMods(x.r, [...(args.design?.armorPriority ?? []), ...priority])))

    for (const { changes } of armorMods)
      for (const { itemId, socketIndex, plugHash } of changes) sockets.push({ itemId, socketIndex, plugHash })

    const reasons = set.map((x) => ({
      ...brief(x.r),
      reasons: x.reasons,
      traitEffects:
        x.r.kind === 'weapon'
          ? active
              .get(x.r)!
              .filter((p) => /trait|weapon perk/i.test(p.type))
              .map((p) => ({ name: p.name, effect: p.effect || undefined }))
          : undefined,
      activeTraits: active
        .get(x.r)!
        .filter((p) => /trait|intrinsic|weapon perk/i.test(p.type))
        .map((p) => p.name),
    }))

    options.push({
      ...(args.design && { fit: bestScore + armor.reduce((n, x) => n + x.score, 0) }),
      anchor: name || 'No exotic armor',
      gear: reasons,
      missingSlots,
      subclass: sub.name,
      armorMods,
      optimization,
      artifactMods,
      artifactStatus: !artifact?.itemInstanceId
        ? 'unavailable'
        : equippedOnly || !allowArtifact
          ? 'unchanged'
          : !artifactChoices
            ? 'unverified'
            : artifactMods.length
              ? 'planned'
              : 'no verified improvement',
      armorTradeoffs: optimization
        ? undefined
        : armorTradeoffs(
            profile,
            characterId,
            armor.map((x) => x.r),
            [priority[0].replace(/ Mod$/, '')],
            !coverage.catalogVersion,
          ),
      abilities: selected.map((p) => p.name),
      unverifiedAbilities: desired.filter((n) => !selected.some((p) => p.name === n)),
      warnings: [
        ...set.filter((x) => x.upgrade).map((x) => `${x.r.name} is ${x.r.power} Power. Check activity scaling before using it.`),
        preferExotic && !best.some((x) => exotic(x.r)) && 'No compatible Exotic weapon selected.',
        required && 'Equipped exotic requires another ability.',
        offElement && 'Check exotic element compatibility.',
        anchor && !intrinsic?.effect && 'Exotic effect unavailable.',
        coverage.catalogStale && 'Effects may be out of date.',
      ].filter(Boolean),
      missingEffects: selected.filter((p) => !p.effect).map((p) => p.name),
      guide: {
        trigger: guide(/defeat|final blow|kill|cast/i),
        sustain: guide(/recharge|energy|regenerat/i),
        recovery: guide(/health|heal|devour|overshield|resistance/i),
        super: selected.filter((p) => /super/i.test(p.type)).map((p) => p.name),
      },
      effects: loop.map((p) => ({ name: p.name, effect: p.effect })),
      selection: { characterId, itemIds, sockets },
      needsPreview: !equippedOnly,
    })
  }

  return options
}
