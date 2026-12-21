import scoring from '../../domain/scoring.json' with { type: 'json' }
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import {
  type GearProfile,
  type Item,
  type ItemDetails,
  WEAPON_SLOTS,
  artifactBucket,
  itemDefinition,
} from '../../domain/inventory/inventory.ts'
import { catalogPlug, catalogVersion } from '../../domain/inventory/catalog.ts'
import { describePlug, socketChoices } from './sockets.ts'

const worth = scoring.artifact
const MAX_PERK_LOOKUPS = 32
const READ_BATCH = 3

type Perk = { plugHash: number; name: string; effect: string }
type Available = { itemId: string; sockets: { socketIndex: number; choices: Perk[]; current?: Perk }[]; installed: number[] }
type Weapon = { type?: string; damage?: string }
const elements = ['Solar', 'Void', 'Arc', 'Stasis', 'Strand']

// Resolve once per comparison. An initial plug alone is not an unlock.
export const availableArtifact = async (
  client: BungieClient,
  member: Membership,
  profile: GearProfile,
  characterId: string,
  artifact: Item,
): Promise<Available | undefined> => {
  const itemId = artifact.itemInstanceId!

  const [def, item, version] = await Promise.all([
    client.definition(itemDefinition, artifact.itemHash),
    client.item<ItemDetails>(member, itemId, [
      Component.ItemInstances,
      Component.ItemSockets,
      Component.ItemCommonData,
      Component.ItemReusablePlugs,
    ]),
    client.catalogVersion?.(),
  ])

  if (def?.inventory?.bucketTypeHash !== artifactBucket || item.item?.data?.itemInstanceId !== itemId || !item.sockets?.data?.sockets)
    return
  const installed: number[] = []
  const sockets: Available['sockets'] = []
  const known = new Map<number, Perk | undefined>()
  let budget = MAX_PERK_LOOKUPS

  const resolve = async (h: number) => {
    if (!known.has(h)) {
      const local = version === catalogVersion ? catalogPlug(h) : undefined
      const plug = local ? { ...local, description: local.effect } : budget-- > 0 ? await describePlug(client, h) : undefined

      known.set(
        h,
        plug?.category === 'artifact_perks' && plug.name && plug.description
          ? { plugHash: h, name: plug.name, effect: plug.description }
          : undefined,
      )
    }

    return known.get(h)
  }

  for (const [socketIndex, s] of item.sockets.data.sockets.entries()) {
    const initial = def.sockets?.socketEntries?.[socketIndex]?.singleInitialItemHash

    if (s.plugHash && s.plugHash !== initial) installed.push(s.plugHash)
    if (!s.isEnabled || s.isVisible === false || !initial || !s.plugHash) continue
    const current = initial === s.plugHash ? undefined : await resolve(s.plugHash)

    if (!current && initial !== s.plugHash) continue
    const choices: Perk[] = []

    for (const option of await socketChoices(client, def, item, profile, characterId, socketIndex, false)) {
      const h = option.plugHash

      if (option.canInsert !== true || option.failureIndexes?.length || !['item', 'unlocks'].includes(option.source)) continue
      if (h === initial) continue
      const perk = await resolve(h)

      if (perk) choices.push(perk)
    }

    if (current || choices.length) sockets.push({ socketIndex, choices, current })
  }

  return { itemId, sockets, installed }
}

const families =
  /\b(linear fusion rifle|fusion rifle|auto rifle|pulse rifle|scout rifle|sniper rifle|trace rifle|machine gun|submachine gun|rocket launcher|grenade launcher|hand cannon|sidearm|shotgun|sword|glaive|bow)s?\b/gi

const conditions = (perk: Perk) => {
  const text = `${perk.name} ${perk.effect}`.toLowerCase()
  const types = [...text.matchAll(families)].map((m) => m[1])
  const matches = elements.filter((e) => new RegExp(`\\b${e}\\b`, 'i').test(text))

  return { text, types, matches }
}

// A collection evaluates the same public perk text many times. Cache only the
// parsed conditions and evaluate each actual weapon and ability set separately.
const parsed = new WeakMap<Perk, ReturnType<typeof conditions>>()

const assess = (perk: Perk, element: string | undefined, weapons: Weapon[], pvp: boolean, effects = '') => {
  if (!parsed.has(perk)) parsed.set(perk, conditions(perk))
  const { text, types, matches } = parsed.get(perk)!
  const type = weapons.find((w) => w.type && types.includes(w.type.toLowerCase()))?.type

  const weapon = weapons.find(
    (w) => w.damage && matches.includes(w.damage) && new RegExp(`${w.damage} (?:weapon|precision|final blow|damage)`, 'i').test(text),
  )

  const subclass = element && matches.includes(element)

  // Preserve general perks and ambiguous triggers. Replace only demonstrably
  // absent weapon families or elements, never an unknown or disabled plug.
  const mismatch =
    (types.length > 0 && !type && weapons.length === WEAPON_SLOTS && weapons.every((w) => w.type)) ||
    (matches.length > 0 &&
      !!element &&
      element !== 'Prismatic' &&
      !subclass &&
      weapons.length === WEAPON_SLOTS &&
      weapons.every((w) => w.damage && !matches.includes(w.damage)) &&
      /weapon|precision final blow/.test(text))

  const chill = /creeping chill|slowed or frozen/.test(text)
  const inactive = chill && (!weapons.some((w) => w.damage === 'Stasis') || !/slow|freeze|frozen|chill clip/i.test(effects))

  const unsuitable =
    inactive ||
    mismatch ||
    (types.length && !type) ||
    (pvp && /champion|combatant|barrier|overload|unstoppable/.test(text)) ||
    (/champion|anti-barrier|overload|unstoppable/.test(text) && !type) ||
    (matches.length && !subclass && !weapon) ||
    (matches.length && /(?:solar|void|arc|stasis|strand) (?:weapon|precision)/.test(text) && !weapon)

  const score = unsuitable ? 0 : (type ? worth.weaponType : 0) + (weapon ? worth.weaponElement : 0) + (subclass ? worth.subclass : 0)

  return { mismatch, score, unsuitable, match: type || weapon?.damage || element }
}

export const matchArtifact = (
  available: Available,
  element: string | undefined,
  weapons: Weapon[],
  pvp: boolean,
  effects = '',
  preferred: string[] = [],
) => {
  const used = new Set(available.installed)
  const selected = []

  const fit = (p: Perk) => {
    const result = assess(p, element, weapons, pvp, effects)

    if (!result.unsuitable && preferred.includes(p.name.toLowerCase())) result.score += worth.preferredPerk
    return result
  }

  const ordered = [...available.sockets].sort((a, b) => Number(!!a.current) - Number(!!b.current) || a.choices.length - b.choices.length)

  for (const { socketIndex, choices, current } of ordered) {
    if (current && !fit(current).mismatch && !preferred.length) continue

    const ranked = choices
      .filter((p) => !used.has(p.plugHash))
      .map((p) => ({ ...p, ...fit(p) }))
      .filter((p) => p.score > 0)
      .sort((a, b) => b.score - a.score || a.plugHash - b.plugHash)

    const pick = ranked[0]

    if (!pick || (current && fit(current).score >= pick.score)) continue
    used.add(pick.plugHash)
    selected.push({
      socketIndex,
      name: pick.name,
      effect: pick.effect,
      match: pick.match,
      plugHash: pick.plugHash,
      replaces: current?.name,
      previousPlug: current?.plugHash,
    })
  }

  return selected
}

export type ArtifactOption = Available & { name: string; equipped: boolean }
export const disabledArtifact = (activity?: string) => /\b(trials|glory)\b/i.test(activity ?? '')
export const localArtifacts = (profile: GearProfile, id: string) =>
  [...(profile.characterEquipment?.data?.[id]?.items ?? []), ...(profile.characterInventories?.data?.[id]?.items ?? [])].filter(
    (r) => r.bucketHash === artifactBucket && r.itemInstanceId,
  )

export const artifactPool = async (client: BungieClient, member: Membership, profile: GearProfile, id: string) => {
  const items = localArtifacts(profile, id)
  const pool: ArtifactOption[] = []

  for (let i = 0; i < items.length; i += READ_BATCH) {
    await Promise.all(
      items.slice(i, i + READ_BATCH).map(async (item) => {
        try {
          const available = await availableArtifact(client, member, profile, id, item)

          if (!available?.sockets.length) return
          const name = (await client.definition(itemDefinition, item.itemHash))?.displayProperties?.name

          pool.push({
            ...available,
            name: name || item.itemInstanceId!,
            equipped: !!profile.characterEquipment?.data?.[id]?.items.some((s) => s.itemInstanceId === item.itemInstanceId),
          })
        } catch {
          /* Unreadable artifacts are counted as unverified, never selected. */
        }
      }),
    )
  }

  return pool.sort((a, b) => Number(b.equipped) - Number(a.equipped) || a.itemId.localeCompare(b.itemId))
}

export const chooseArtifact = (
  pool: ArtifactOption[],
  element: string | undefined,
  weapons: Weapon[],
  pvp: boolean,
  effects: string,
  preferred: string[] = [],
  required: string[] = [],
) => {
  const wanted = [...required, ...preferred].map((n) => n.toLowerCase())

  return pool
    .flatMap((a) => {
      const changes = matchArtifact(a, element, weapons, pvp, effects, wanted)

      const active = a.sockets.flatMap((s) => {
        const picked = changes.find((c) => c.socketIndex === s.socketIndex) ?? s.current

        if (!picked) return []
        const fit = assess(picked, element, weapons, pvp, effects)

        return [{ name: picked.name, condition: picked.effect, fit: fit.score, eligible: !fit.unsuitable }]
      })

      const names = [a.name, a.itemId, ...active.filter((p) => p.eligible).map((p) => p.name)].map((n) => n.toLowerCase())

      if (required.some((n) => !names.includes(n.toLowerCase()))) return []
      const score = active.reduce((n, p) => n + p.fit, 0) + wanted.filter((n) => names.includes(n)).length * worth.wantedName

      return [{ itemId: a.itemId, name: a.name, changes, active, score, equipped: a.equipped }]
    })
    .sort((a, b) => b.score - a.score || Number(b.equipped) - Number(a.equipped) || a.changes.length - b.changes.length)[0]
}
