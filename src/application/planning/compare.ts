import { Component } from '../../domain/components.ts'
import { diverseTrios, weaponModel } from '../../domain/builds/ranking.ts'
import { readiness } from './readiness.ts'
import { availableArtifact, disabledArtifact, matchArtifact } from './artifact.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  artifactBucket,
  inventoryComponents,
  itemDefinition,
} from '../../domain/inventory/inventory.ts'
import { type Candidate, inventory } from './search.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { type SocketChange, socketChoices } from './sockets.ts'
import { elements, elementOf as subclassElement } from '../execution/loadouts.ts'
import { armorPlanner, isCrucible, preferences } from './armor.ts'
import { type Goals, armorTradeoffs, solveArmor } from './optimizer.ts'
import { ownedPlugs, wishlistMatch } from '../../domain/loot/rolls.ts'
type Effect = NonNullable<ReturnType<typeof catalogPlug>>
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
const normal = (value?: string) => value?.toLowerCase().replaceAll('’', "'")
const exotic = (r: Candidate) => r.rarity === 'Exotic'
const kitSlots = ['kinetic', 'energy', 'power', 'helmet', 'gauntlets', 'chest', 'legs', 'class item']
const brief = (r: Candidate) => ({
  itemId: r.itemId!,
  name: r.name,
  type: r.type,
  slot: r.slot,
  power: r.power,
  damage: r.damage,
  ammo: r.ammo,
  action: r.action,
  automaticReplacement: r.automaticReplacement,
  source: r.characterId,
})

type Request = {
  design?: {
    inventory: Awaited<ReturnType<typeof inventory>>
    desired: Map<string, string[]>
    rank: (r: Candidate) => number
    perkRank: (name: string) => number
    armorPriority: string[]
    fixed: SocketChange[]
    readiness: ReturnType<typeof readiness>
    variety: boolean
    priorUses: Map<string, number>
    scoreKit: (weapons: Candidate[]) => number
    planMods: ReturnType<typeof armorPlanner>
  }
  statGoals?: Goals
  characterId: string
  subclass?: string
  goal: string
  activity?: string
  retain?: string[]
  limit: number
  equippedOnly?: boolean
  artifactMods?: boolean
  armorMods?: boolean
  excludeSaved?: boolean
  avoidExotics?: string[]
}

export async function compareBuilds(client: BungieClient, membership: Membership, args: Request) {
  const { characterId, goal, activity, equippedOnly } = args
  const aim = `${goal} ${activity ?? ''}`.toLowerCase()
  const allowArtifact = args.artifactMods !== false && !disabledArtifact(aim)
  const explosions =
    !isCrucible(aim) && /explosi|blow (stuff |things )?up|incandescent|firefly|dragonfly|chain reaction|voltshot|destabilizing/.test(aim)
  const preferExotic = /exotic (weapon|gun)/.test(aim)
  const preferNew = /(?:unique|different|unused|new) (?:guns|weapons)/.test(aim)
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
  const reachable = (r: Candidate) =>
    r.action === 'replace_on_source' ? !equippedOnly && !!r.automaticReplacement : !['blocked', 'retrieve'].includes(r.action)
  const subclasses = rows.filter((r) => r.kind === 'subclass' && r.characterId === characterId)
  const elementOf = (r: Candidate) => subclassElement(r.name)
  const sub = subclasses.find((r) =>
    !args.subclass || equippedOnly ? on(r) : [normal(r.name), normal(elementOf(r))].includes(normal(args.subclass)),
  )
  const saved = profile.characterLoadouts?.data?.[characterId]?.loadouts
  const savedIds = new Set(saved?.flatMap((row) => row.items.map((i) => i.itemInstanceId)))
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
  if (!equippedOnly && args.excludeSaved && !saved) return { ...context, options: [], reason: 'Saved loadouts are unavailable.' }
  if (!sub) return { ...context, options: [], reason: 'Requested subclass unavailable or unresolved.', available: subclasses.map(brief) }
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
    return { ...context, options: [], reason: `Subclass choices unavailable for ${sub.name}. Check this build individually.` }
  const fallback = new Map<number, Effect>()
  const effect = (hash: number) => catalogPlug(hash) ?? fallback.get(hash)
  const subSockets = item.sockets?.data?.sockets ?? []
  const available = await Promise.all(
    subSockets.map(async (s, index) => {
      if (!def || s.isVisible === false) return []
      const options = await socketChoices(client, def, item, profile, characterId, index, false)
      return options.filter(
        (o) => o.source === 'installed' || (o.canInsert === true && !o.failureIndexes?.length && o.source !== 'definition'),
      )
    }),
  )
  // With a matching bundled catalog, unknown entries are often empty or cosmetic plugs.
  const bundled = args.design && coverage.catalogVersion && !coverage.catalogStale
  const missing = new Set(
    bundled
      ? []
      : available
          .flat()
          .map((o) => o.plugHash)
          .filter((h) => !effect(h)),
  )
  if (!coverage.catalogVersion)
    for (const row of rows) {
      for (const s of profileSockets[row.itemId!]?.sockets ?? []) if (s.plugHash) missing.add(s.plugHash)
    }
  await Promise.all(
    [...missing].slice(0, 20).map(async (hash) => {
      const plug = await client.definition(itemDefinition, hash)
      if (plug?.displayProperties?.name)
        fallback.set(hash, {
          hash,
          name: plug.displayProperties.name,
          effect: plug.displayProperties.description ?? '',
          type: plug.itemTypeDisplayName ?? '',
          category: plug.plug?.plugCategoryIdentifier ?? '',
        })
    }),
  )
  function effects(r: Candidate) {
    const list = profileSockets[r.itemId!]?.sockets ?? []
    const hashes = list.flatMap((s) => (s.isEnabled !== false && s.plugHash ? [s.plugHash] : []))
    if (r.intrinsicHash && exotic(r)) hashes.push(r.intrinsicHash)
    return [...new Set(hashes)].map(effect).filter((e): e is Effect => !!e && !e.name.startsWith('Empty '))
  }
  const active = new Map(rows.map((r) => [r, effects(r)]))
  const savedGuns = new Set(rows.filter((r) => r.kind === 'weapon' && savedIds.has(r.itemId!)).map((r) => r.itemHash))
  const survival = /surviv|safe|solo|grandmaster|endgame|heal/.test(aim)
  const boss = /boss|damage|dps|raid/.test(aim)
  const mode = isCrucible(aim) ? 'pvp' : /pve|grandmaster|raid|dungeon|nightfall|strike|boss/.test(aim) ? 'pve' : undefined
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
  const rated = rows
    .filter((r) => kitSlots.includes(r.slot) && (equippedOnly ? on(r) : pinned(r)))
    .map((r) => {
      const traits = active.get(r)!
      const reasons: string[] = []
      const perkChanges: SocketChange[] = []
      let score = (on(r) ? 2 : 0) + (args.design?.rank(r) ?? 0)
      if (r.damage && r.damage === element) {
        score += mode === 'pvp' ? 2 : 14
        reasons.push(`${element} damage`)
      }
      const matches = traits.filter((t) => emphasis.some((pattern) => pattern.test(t.effect)))
      if (matches.length) {
        score += Math.min(3, matches.length) * 5
        reasons.push(...matches.slice(0, 3).map((t) => t.name))
      }
      if (exotic(r) && traits.some((t) => t.effect)) score += 3
      if (r.kind === 'weapon' && !coverage.catalogStale) {
        const plugs = ownedPlugs(profile, r.itemId!).plugs
        const activePlugs = plugs.filter((p) => p.active)
        if (preferNew && !savedGuns.has(r.itemHash)) score += 18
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
            score += aim.includes(p.name.toLowerCase()) ? 34 : 21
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
          score += Math.min(4, match.matches.length)
          reasons.push(`Active perks match a community wishlist (${match.mode}).`)
        }
      }
      if (r.kind === 'armor') {
        if (args.armorMods !== false && r.energy) score += Math.min(5, r.energy.energyCapacity / 2)
        const stats = Object.values(profile.itemComponents?.stats?.data?.[r.itemId!]?.stats ?? {})
        score += Math.min(5, stats.reduce((n, s) => n + s.value, 0) / 25)
      }
      const { gap, upgrade, legacy, penalty } = quality.get(r)!
      score -= penalty
      if (legacy) reasons.push('Armor 2.0')
      if (gap > 40) reasons.push(`Power is ${gap} below your highest available in this slot.`)
      return { r, score, reasons, perkChanges, upgrade }
    })
    .sort((a, b) => b.score - a.score)
  const ranked = rated.filter((x) => reachable(x.r))
  const rejected: { name?: string; reason: string }[] = []
  const alternatives = rated
    .filter((x) => !reachable(x.r) && (x.r.damage === element || exotic(x.r)))
    .slice(0, 10)
    .map((x) => ({ ...brief(x.r), reasons: x.reasons }))
  const weapons = kitSlots.slice(0, 3).map((slot) => ranked.filter((x) => x.r.slot === slot))
  // Compare complete ammo combinations, keeping a non-exotic fallback for every slot.
  const shortlist = weapons.map((list) => {
    const seen = new Set<string>()
    const categories = new Map<string, typeof list>()
    for (const x of list) {
      const key = `${x.r.ammo}/${exotic(x.r)}`
      const model = `${key}/${weaponModel(x.r)}`
      if (seen.has(model)) continue
      seen.add(model)
      const group = categories.get(key) ?? []
      group.push(x)
      categories.set(key, group)
    }
    const d = args.design
    return [...categories.values()].flatMap((group) => {
      if (!d?.variety) return group.slice(0, d ? 3 : 1)
      const adjusted = (x: (typeof group)[number]) => x.score - 24 * (d.priorUses.get(weaponModel(x.r)) ?? 0)
      return [
        ...group.slice(0, 3),
        ...group
          .slice(3)
          .sort((a, b) => adjusted(b) - adjusted(a))
          .slice(0, 3),
      ]
    })
  })
  const trios: { set: typeof ranked; score: number; models: string[] }[] = []
  let best: typeof ranked = [],
    bestScore = -Infinity
  const visit = (i: number, set: typeof ranked) => {
    if (i === 3) {
      const ammo = new Set(set.map((x) => x.r.ammo))
      const n =
        set.reduce((sum, x) => sum + x.score, 0) +
        (ammo.has('Primary') && ammo.has('Special') ? 22 : 0) +
        (preferExotic && set.some((x) => exotic(x.r)) ? 100 : 0)
      if (args.design) trios.push({ set, score: n, models: set.map((x) => weaponModel(x.r)) })
      if (n > bestScore) {
        best = set
        bestScore = n
      }
      return
    }
    if (!shortlist[i].length) return visit(i + 1, set)
    for (const x of shortlist[i]) {
      if (exotic(x.r) && set.some((y) => exotic(y.r))) continue
      visit(i + 1, [...set, x])
    }
  }
  visit(0, [])
  let kits = [{ set: best, score: bestScore }]
  if (args.design && trios.length) {
    const d = args.design
    const top = trios.sort((a, b) => b.score - a.score).slice(0, 12)
    const pool = d.variety ? [...new Set([...top, ...diverseTrios(trios, d.priorUses, 8)])] : top
    const scored = pool.map((t) => ({ ...t, score: t.score + d.scoreKit(t.set.map((x) => x.r)) }))
    kits = diverseTrios(scored, d.priorUses, d.variety ? 5 : 1)
  }
  const anchors = ranked
    .filter(
      (x) =>
        x.r.kind === 'armor' &&
        exotic(x.r) &&
        (equippedOnly ||
          ((!args.excludeSaved || !savedAnchors.has(x.r.name)) && !args.avoidExotics?.some((n) => normal(n) === normal(x.r.name)))),
    )
    .sort(
      (a, b) =>
        Number(a.upgrade) - Number(b.upgrade) ||
        (args.design ? b.score - a.score : Number(savedAnchors.has(a.r.name)) - Number(savedAnchors.has(b.r.name)) || b.score - a.score),
    )
  const planMods = args.design?.planMods ?? armorPlanner(client, membership, profile, characterId)
  const options = []
  const used = new Set<string>()
  for (const anchor of [...anchors.filter((x) => !x.upgrade), undefined, ...anchors.filter((x) => x.upgrade)]) {
    if (anchor && used.has(anchor.r.name!)) continue
    const name = anchor?.r.name ?? ''
    const rules = requirements[name]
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
    const selected: Effect[] = []
    const abilities: SocketChange[] = []
    const seen = new Set<number>()
    for (const [index, choices] of available.entries()) {
      const current = subSockets[index]
      if (current.isEnabled === false) continue
      const eligible = choices.filter((o) => !seen.has(o.plugHash) && o.canInsert !== false)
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
                    normal(effect(o.plugHash)?.name) === normal(n) &&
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
    const intrinsic = anchor && active.get(anchor.r)!.find((p) => /intrinsic/i.test(p.type))
    const required = rules && !selected.some((p) => rules.test(p.name))
    const otherElement =
      !args.design?.desired.has(name) && intrinsic && Object.keys(elements).find((e) => e !== element && intrinsic.effect.includes(e))
    const offElement = otherElement && !intrinsic?.effect.includes(element ?? '?') && element !== 'Prismatic' && !rules
    if (anchor && !equippedOnly && (required || offElement || (!intrinsic?.effect && !rules))) {
      rejected.push({
        name,
        reason: required
          ? `Required ability unavailable or unverified for this selection. Check ${rules!.source
              .replace(/[\^$()]/g, '')
              .replaceAll('|', ' or ')
              .replace('Storm.s', 'Storm’s')}.`
          : offElement
            ? `Effect references ${otherElement}. Check compatibility.`
            : 'Intrinsic effect unavailable.',
      })
      continue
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
      rejected.push({ name, reason: optimization.reason })
      continue
    }
    const armor = optimization?.selection
      ? ranked.filter((x) => optimization.selection!.itemIds.includes(x.r.itemId!))
      : kitSlots.slice(3).flatMap((slot) => {
          const pick = anchor?.r.slot === slot ? anchor : ranked.find((x) => x.r.slot === slot && !exotic(x.r))
          return pick ? [pick] : []
        })
    const before = options.length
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
    if (options.length === before) continue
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
      .slice(0, 12),
    alternatives,
    inspectedCopies: rows.filter((r) => profileSockets[r.itemId!]).length,
    eligibleCopies: rows.length,
    comparison: kitSlots.slice(0, 3).map((slot) => ({
      slot,
      ownedTypes: [...new Set(rows.filter((r) => r.slot === slot).map((r) => r.type || 'Unknown'))],
      reachableCopies: ranked.filter((x) => x.r.slot === slot).length,
      candidates: ranked
        .filter((x) => x.r.slot === slot)
        .slice(0, 4)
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
      : 'No verified complete combination found. Check the retained items, blocked sources, unresolved effects and empty slots.',
  }
}
