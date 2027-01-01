// Reads one build request against the account: what is pinned, what is wanted and whether it can be met at all.
import { exotic } from '../../domain/inventory/inventory.ts'
import { type Preferences } from '../../domain/builds/ranking.ts'
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { type ItemDetails, itemDefinition } from '../../domain/inventory/inventory.ts'
import { elementOf } from '../../domain/loadouts/style.ts'
import { planBuildSockets } from '../execution/planSockets.ts'
import type { Selection } from '../execution/operations.ts'
import { armorMod, armorPlanner, isCrucible } from './armor.ts'
import { disabledArtifact, localArtifacts } from './artifact.ts'
import type { Goals } from './optimizer.ts'
import { reachable, readiness } from './readiness.ts'
import { type Candidate } from './search.ts'
import { skipArtifact, snapshot } from './snapshot.ts'
import { type SocketChange, socketChoices } from './sockets.ts'
import { normalize } from '../../shared/text.ts'
import { savedGear } from './savedGear.ts'

const MAX_NAME_LOOKUPS = 24

export type Brief = Partial<Omit<Selection, 'characterId' | 'replacements'>> & {
  excludeSaved?: boolean
  armorMods?: boolean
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
export const sameSocket = (a: SocketChange, b: SocketChange) => a.itemId === b.itemId && a.socketIndex === b.socketIndex
export const key = (r: Candidate) => r.itemId!
export const named = (r: Candidate, n: string) => [normalize(r.name), key(r)].includes(normalize(n))
export const modName = (hash: number) => catalogPlug(hash)?.name || armorMod(hash)?.name

const policy = (b: Brief) => ({
  activity: b.activity,
  artifact: b.artifact,
  slot: b.slot,
  overwrite: b.overwrite ?? false,
  appearance: b.appearance,
})

export const common = (r: Candidate) => ({ id: key(r), name: r.name, from: r.characterId ?? r.location, slot: r.slot })
export const failed = (reason: string) => ({ failed: reason })

export type Workspace = Awaited<ReturnType<typeof openWorkspace>>

// Everything read once for a design call and shared by each request in it.
export const openWorkspace = async (
  base: BungieClient,
  m: Membership,
  characterId: string,
  briefs: Brief[],
  mode: Mode,
  saved: Preferences,
) => {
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

  return {
    savedGear: savedGear(profile),
    ctx,
    m,
    characterId,
    briefs,
    mode,
    saved,
    inventoryData,
    client,
    profile,
    pool,
    rows,
    coverage,
    quality,
    priorUses,
    cls,
    byId,
    planMods,
    local,
    slots,
  }
}

export type Plan = Extract<Awaited<ReturnType<typeof readBrief>>, { failed: undefined }>

export const readBrief = async (ws: Workspace, b: Brief) => {
  const { mode, saved, byId, rows, quality, local, client, m, characterId, profile } = ws
  const locked = mode === 'fill' || mode === 'validate'

  if (b.excludeSaved && !ws.savedGear.complete) return failed('Cannot verify saved gear for every character. Refresh loadouts.')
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

  if (pins.length !== ids.size) return failed(`Missing or incompatible instance ${[...ids].filter((id) => !byId.has(id)).join(', ')}`)

  const unavailable = new Map<string, Set<string>>()

  for (const n of required) {
    if (pins.some((r) => named(r, n))) continue
    const matches = rows.filter((r) => named(r, n))

    if (!matches.length) continue // Can also be an ability, perk or mod.
    if (mode === 'validate') return failed(`Required item absent from submission: ${n}`)

    const pick = matches
      .filter((r) => !b.excludeSaved || !ws.savedGear.uses.has(key(r)) || required.includes(key(r)))
      .filter(reachable)
      .sort((a, b) => quality.get(a)!.penalty - quality.get(b)!.penalty || (b.power ?? 0) - (a.power ?? 0))[0]

    if (!pick) {
      const reason =
        b.excludeSaved && matches.some(reachable)
          ? 'All reachable copies are saved. Pin an exact instance to allow reuse'
          : 'No reachable copy found'

      unavailable.set(normalize(n), new Set([reason]))
      continue
    }

    pins.push(pick)
  }

  const blocked = pins.find((r) => !reachable(r))

  if (blocked) return failed(`Cannot move ${blocked.name} from ${blocked.location}`)
  if (
    new Set(pins.map((r) => r.slot)).size !== pins.length ||
    ['weapon', 'armor'].some((k) => pins.filter((r) => r.kind === k && exotic(r)).length > 1)
  )
    return failed(`Conflicting slots or Exotic limits: ${pins.map((r) => r.name).join(', ')}`)
  const sub = pins.find((r) => r.kind === 'subclass')
  const element = elementOf(b.subclass) ?? elementOf(sub?.name)

  if (b.subclass && (!elementOf(b.subclass) || (sub && elementOf(sub.name) !== element)))
    return failed(`Requested subclass conflicts with the supplied selection: ${b.subclass}`)
  const artifact = pins.find((r) => r.kind === 'artifact')
  const skip = skipArtifact({ itemIds: [], sockets: [], artifact: b.artifact, activity: aim })

  if (artifact && (skip || !local.some((a) => a.itemInstanceId === key(artifact))))
    return failed('Artifact disabled or on another character.')
  const input = { ...policy(b), ...(skip ? { artifact: 'keep' as const } : {}) }

  if (fixed.length) {
    const preview = await planBuildSockets(client, m, characterId, fixed, profile, pins.map(key))

    if (!preview.ready) return failed(preview.problems.map((p) => p.reason).join(' '))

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
        return failed(`Locked or unverified socket ${c.socketIndex} on ${c.itemId}`)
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
      [...unknown].slice(0, MAX_NAME_LOOKUPS).map(async (h) => {
        const name = (await client.definition(itemDefinition, h))?.displayProperties?.name

        if (name) fallback.set(h, name)
      }),
    )
  }

  return {
    failed: undefined,
    unavailable,
    b,
    locked,
    prefs,
    aim,
    pvp,
    goal,
    required,
    preferred,
    wanted,
    fixed,
    pins,
    sub,
    element,
    artifact,
    skip,
    input,
    equipped,
    fallback,
  }
}
