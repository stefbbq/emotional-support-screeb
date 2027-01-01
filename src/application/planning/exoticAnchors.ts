// Tries each exotic armor piece as the centre of a build: the abilities it needs and the armor around it.
import { WEAPON_SLOTS, exotic } from '../../domain/inventory/inventory.ts'
import { elements } from '../execution/loadouts.ts'
import { type Effect, type Rated, type Request, type Scene, kitSlots } from './buildCandidates.ts'
import { solveArmor } from './optimizer.ts'
import type { PlugChoices } from './plugEffects.ts'
import type { Candidate } from './search.ts'
import type { SocketChange } from './sockets.ts'
import { fold } from '../../shared/text.ts'

export const requirements: Record<string, RegExp> = {
  'Lucky Raspberry': /^Arcbolt Grenade$/,
  "Shinobu's Vow": /^Skip Grenade$/,
  'Balance of Power': /^Threaded Specter$/,
  "Cyrtarachne's Facade": /^Grapple$/,
  Moirai: /^Threaded Spike$/,
  'Raiden Flux': /^Arc Staff$/,
  "Liar's Handshake": /^Combination Blow$|^Disorienting Blow$/,
  Omnioculus: /^Snare Bomb$/,
  'Mask of Bakris': /^(Silence and Squall|Gathering Storm|Arc Staff|Storm.s Edge)$/,
  'Renewal Grasps': /^Duskfield Grenade$/,
  'Phoenix Protocol': /^Well of Radiance$/,
  'Skull of Dire Ahamkara': /^Nova Bomb/,
  'Contraverse Hold': /^Chaos Accelerant$/,
  Briarbinds: /^Child of the Old Gods$/,
  'Geomag Stabilizers': /^Chaos Reach$/,
  'Cuirass of the Falling Star': /^Thundercrash$/,
  'Orpheus Rig': /Shadowshot/,
  'Celestial Nighthawk': /Golden Gun/,
}

// Exotics that are not an upgrade risk come first, then a build with no exotic, then the rest.
export const exoticAnchors = (ranked: Rated[], args: Request, savedAnchors: Set<string | undefined>) => {
  const { equippedOnly } = args

  const anchors = ranked
    .filter((x) => x.r.kind === 'armor' && exotic(x.r) && (equippedOnly || !args.avoidExotics?.some((n) => fold(n) === fold(x.r.name))))
    .sort(
      (a, b) =>
        Number(a.upgrade) - Number(b.upgrade) ||
        (args.design ? b.score - a.score : Number(savedAnchors.has(a.r.name)) - Number(savedAnchors.has(b.r.name)) || b.score - a.score),
    )

  return [...anchors.filter((x) => !x.upgrade), undefined, ...anchors.filter((x) => x.upgrade)]
}

const desiredAbilities = (name: string, sub: Candidate, aim: string, args: Request): string[] => {
  const { equippedOnly } = args

  const desired =
    args.design?.desired.get(name) ??
    args.design?.desired.get('') ??
    (!equippedOnly && name === "Gyrfalcon's Hauberk"
      ? ['Stylish Executioner', 'Vanishing Step']
      : !equippedOnly && name === 'The Sixth Coyote' && sub.name === 'Threadrunner' && /suspend/.test(aim)
        ? ['Shackle Grenade', 'Ensnaring Slam']
        : !equippedOnly && name === "Assassin's Cowl" && sub.name === 'Prismatic Hunter' && /melee/.test(aim)
          ? ['Combination Blow', "Gambler's Dodge"]
          : !equippedOnly && sub.name === 'Voidwalker'
            ? [
                'Feed the Void',
                name === 'Briarbinds' ? 'Child of the Old Gods' : 'Chaos Accelerant',
                'Vortex Grenade',
                'Healing Rift',
                'Nova Bomb: Vortex',
                'Echo of Remnants',
                'Echo of Starvation',
                'Echo of Instability',
                'Echo of Persistence',
              ]
            : [])

  return desired
}

const chooseAbilities = (p: {
  available: PlugChoices['available']
  subSockets: PlugChoices['subSockets']
  desired: string[]
  rules?: RegExp
  effect: Scene['effect']
  sub: Candidate
  args: Request
}) => {
  const { available, subSockets, desired, rules, effect, sub, args } = p
  const { equippedOnly } = args
  const selected: Effect[] = []
  const abilities: SocketChange[] = []
  const seen = new Set<number>()

  // Assign constrained requirements before defaults. Move a flexible choice
  // to another eligible socket if a later requirement has only one home.
  const assigned = new Map<number, number>()
  const fixed = args.design?.fixed.filter((c) => c.itemId === sub.itemId) ?? []

  const assign = (hash: number, visited: Set<number>): boolean => {
    for (const [i, options] of available.entries()) {
      if (visited.has(i) || subSockets[i].isEnabled === false || fixed.some((c) => c.socketIndex === i)) continue
      if (!options.some((o) => o.plugHash === hash && (o.source === 'installed' || o.canInsert))) continue
      if (subSockets.some((s, j) => i !== j && s.isEnabled !== false && s.plugHash === hash)) continue
      visited.add(i)
      const prior = assigned.get(i)

      if (prior === undefined || assign(prior, visited)) {
        assigned.set(i, hash)
        return true
      }
    }

    return false
  }

  for (const name of args.design?.required ?? []) {
    const match = available.flat().find((o) => fold(effect(o.plugHash)?.name) === fold(name))

    if (match && !fixed.some((c) => c.plugHash === match.plugHash) && ![...assigned.values()].includes(match.plugHash))
      assign(match.plugHash, new Set())
  }

  const reserved = new Set([...assigned.values(), ...fixed.map((c) => c.plugHash)])

  for (const [index, choices] of available.entries()) {
    const current = subSockets[index]

    if (current.isEnabled === false) continue
    const pin = fixed.find((s) => s.socketIndex === index)?.plugHash ?? assigned.get(index)

    const eligible = choices.filter(
      (o) =>
        !seen.has(o.plugHash) &&
        (o.canInsert !== false || o.source === 'installed') &&
        (pin !== undefined ? o.plugHash === pin : !reserved.has(o.plugHash)),
    )

    const installed = eligible.find((o) => o.source === 'installed')

    // Preserve a working pair or fragment order. Swapping two occupied sockets in sequence
    // would transiently install the same plug twice, which Bungie rejects.
    const preferred =
      !args.design && installed && desired.includes(effect(installed.plugHash)?.name ?? '')
        ? installed
        : desired
            .map((n) =>
              eligible.find(
                (o) =>
                  fold(effect(o.plugHash)?.name) === fold(n) &&
                  !subSockets.some((s, i) => i !== index && s.isEnabled !== false && s.plugHash === o.plugHash),
              ),
            )
            .find(Boolean)

    const forced = args.design?.fixed.find((s) => s.itemId === sub.itemId && s.socketIndex === index)

    const pick = forced
      ? eligible.find((o) => o.plugHash === forced.plugHash)
      : args.design && preferred
        ? preferred
        : ((equippedOnly
            ? undefined
            : installed && rules?.test(effect(installed.plugHash)?.name ?? '')
              ? installed
              : (eligible.find(
                  (o) =>
                    rules?.test(effect(o.plugHash)?.name ?? '') &&
                    !subSockets.some((s, i) => i !== index && s.isEnabled !== false && s.plugHash === o.plugHash),
                ) ?? preferred)) ?? installed)

    if (!pick) continue
    const plug = effect(pick.plugHash)

    seen.add(pick.plugHash)
    if (plug && !plug.name.startsWith('Empty ')) selected.push(plug)
    if (current.plugHash !== pick.plugHash) abilities.push({ itemId: sub.itemId!, socketIndex: index, plugHash: pick.plugHash })
  }

  return { selected, abilities }
}

export type AnchorPlan = Extract<ReturnType<typeof planAnchor>, { rejected: undefined }>

export const planAnchor = (
  scene: Scene,
  p: {
    anchor?: Rated
    name: string
    sub: Candidate
    subSockets: PlugChoices['subSockets']
    available: PlugChoices['available']
    ranked: Rated[]
    keep: (Candidate | undefined)[]
  },
) => {
  const { args, aim, profile, coverage, element, effect, active } = scene
  const { anchor, name, sub, subSockets, available, ranked, keep } = p
  const { characterId, equippedOnly } = args
  const rules = requirements[name]
  const desired = desiredAbilities(name, sub, aim, args)
  const { selected, abilities } = chooseAbilities({ available, subSockets, desired, rules, effect, sub, args })
  const intrinsic = anchor && active.get(anchor.r)!.find((p) => /intrinsic/i.test(p.type))
  const required = rules && !selected.some((p) => rules.test(p.name))

  const otherElement =
    !args.design?.desired.has(name) && intrinsic && Object.keys(elements).find((e) => e !== element && intrinsic.effect.includes(e))

  const offElement = otherElement && !intrinsic?.effect.includes(element ?? '?') && element !== 'Prismatic' && !rules

  if (anchor && !equippedOnly && (required || offElement || (!intrinsic?.effect && !rules))) {
    return {
      rejected: {
        name,
        reason: required
          ? `Required ability unavailable or unverified for this selection. Check ${rules!.source
              .replace(/[\^$()]/g, '')
              .replaceAll('|', ' or ')
              .replace('Storm.s', 'Storm’s')}.`
          : offElement
            ? `Effect references ${otherElement}. Check compatibility.`
            : 'Intrinsic effect unavailable.',
      },
    }
  }

  const optimization =
    args.statGoals && !equippedOnly
      ? solveArmor(
          ranked.filter((x) => x.r.kind === 'armor' && (!exotic(x.r) || x === anchor)).map((x) => x.r),
          profile,
          {
            ...args.statGoals,
            retain: [
              ...new Set([...keep.filter((x) => x?.kind === 'armor').map((x) => x!.itemId!), ...(anchor ? [anchor.r.itemId!] : [])]),
            ],
            armorMods: args.armorMods !== false && !coverage.catalogStale,
          },
          selected.map((p) => p.hash),
          !coverage.catalogVersion,
          characterId,
        )
      : undefined

  if (optimization && !optimization.selection) {
    return { rejected: { name, reason: optimization.reason } }
  }

  const armor = optimization?.selection
    ? ranked.filter((x) => optimization.selection!.itemIds.includes(x.r.itemId!))
    : kitSlots.slice(WEAPON_SLOTS).flatMap((slot) => {
        const pick = anchor?.r.slot === slot ? anchor : ranked.find((x) => x.r.slot === slot && !exotic(x.r))

        return pick ? [pick] : []
      })

  return { rejected: undefined, anchor, name, desired, selected, abilities, intrinsic, required, offElement, optimization, armor }
}
