import { ClassType, ItemType } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import { Refusal } from '../../shared/refusal.ts'
import { catalogVersion, planningDefinition } from '../../domain/inventory/catalog.ts'
import { delay, hex } from '../../shared/runtime.ts'
import { type BungieClient, BungieRejection, BungieThrottle, PendingProfile } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  gearSlots,
  inventoryComponents,
  itemDefinition,
  listOwned,
  requireCharacter,
} from '../../domain/inventory/inventory.ts'
import {
  type Kind,
  type Look,
  type Piece,
  type Preset,
  type Slot,
  cosmetic,
  designLook,
  kinds,
  normalize,
  planLook,
  slots,
} from '../../domain/inventory/fashion.ts'
import { type SocketChange, socketChoices } from './sockets.ts'

const RETRY_DELAY_MS = 200
const ITEM_RETRY_DELAY_MS = 250
const READ_ATTEMPTS = 2
const MAX_PRESETS = 50

export type Wardrobe = {
  readLooks(): Promise<Preset[] | undefined>
  saveLooks(data: Preset[]): Promise<void>
}
type Request = {
  action: 'list' | 'options' | 'preview' | 'save' | 'delete' | 'apply'
  name?: string
  preset?: string
  membershipId?: string
  characterId?: string
  armorIds?: string[]
  goal?: string
  subclass?: string
  shader?: number
  pieces?: Look
  overwrite?: boolean
  slot?: Slot
  kind?: Kind
  query?: string
  offset: number
  limit: number
  approval?: string
}

const readPieces = async (client: BungieClient, args: Request, characterId: string) => {
  const membership = await client.membership(args.membershipId)

  const [profile, version] = await Promise.all([
    client.profile<GearProfile>(membership, [...inventoryComponents, Component.ItemSockets, Component.ItemReusablePlugs], 'approval'),
    client.catalogVersion?.(),
  ])

  const target = requireCharacter(profile, characterId)
  const owned = listOwned(profile)
  const selected = args.armorIds ?? []
  const bySlot = new Map<Slot, string>()
  const incomplete = (reason: string) => new PendingProfile(reason, { observed: profile.responseMintedTimestamp })
  const definitions = new Map<number, Promise<NonNullable<ReturnType<typeof planningDefinition>>>>()

  const definition = (hash: number) => {
    if (!definitions.has(hash))
      definitions.set(
        hash,
        (async () => {
          const local = version === catalogVersion ? planningDefinition(hash) : undefined

          if (local?.sockets?.socketEntries?.length) return local

          for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
            if (attempt) await delay(RETRY_DELAY_MS)
            const def = await client.definition(itemDefinition, hash)

            if (def) return def
          }

          throw incomplete(`Armor definition ${hash} is unavailable. Retry this preview.`)
        })(),
      )
    return definitions.get(hash)!
  }

  for (const row of owned.values()) {
    const slot = gearSlots[row.bucketHash] as Slot

    if (row.characterId === characterId && row.location === 'equipped' && slots.includes(slot)) bySlot.set(slot, row.itemInstanceId)
  }

  // Replace the target first. A stale piece left behind should never block its replacement.
  const overrides = await Promise.all(
    selected.map(async (id) => {
      const row = owned.get(id)

      if (!row || row.location === 'postmaster') throw Error(`Armor unavailable: ${id}`)
      const def = await definition(row.itemHash)

      return { id, slot: gearSlots[def.inventory?.bucketTypeHash ?? row.bucketHash] as Slot }
    }),
  )

  if (new Set(overrides.map((o) => o.slot)).size !== selected.length) throw Error('Supply at most one armor item per slot.')
  for (const { id, slot } of overrides) bySlot.set(slot, id)

  const pieces = await Promise.all(
    [...bySlot].map(async ([slot, itemId]) => {
      const row = owned.get(itemId)!
      const def = await definition(row.itemHash)

      if (
        def.itemType !== ItemType.Armor ||
        !slots.includes(slot) ||
        (def.classType !== undefined && def.classType < ClassType.Unknown && target.classType !== def.classType)
      )
        throw Error(`Cannot confirm compatible armor for ${itemId}.`)
      const name = def.displayProperties?.name ?? slot
      // The profile provides both the equipped instance and its sockets in one
      // observation. Only query individual items for incomplete components.
      const live = profile.itemComponents?.sockets?.data?.[itemId]
      const reusable = profile.itemComponents?.reusablePlugs?.data?.[itemId]
      let item: ItemDetails | undefined

      if (live?.sockets?.length && reusable?.plugs) {
        item = { item: { data: row }, sockets: { data: live }, reusablePlugs: { data: reusable } }
      } else {
        for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
          if (attempt) await delay(ITEM_RETRY_DELAY_MS)

          try {
            const detail = await client.item<ItemDetails>(membership, itemId, [
              Component.ItemInstances,
              Component.ItemSockets,
              Component.ItemReusablePlugs,
            ])

            if (
              detail.item?.data?.itemInstanceId !== itemId ||
              detail.item.data.itemHash !== row.itemHash ||
              !detail.sockets?.data?.sockets?.length
            )
              continue

            if (
              live?.sockets.some((s, i) => s.plugHash && cosmetic(s.plugHash) && s.plugHash !== detail.sockets!.data!.sockets[i]?.plugHash)
            ) {
              if (attempt) throw incomplete(`Bungie socket snapshots disagree for ${name}. Preview again shortly.`)
              continue
            }

            item = detail
            break
          } catch (error) {
            if (attempt || error instanceof BungieRejection || error instanceof BungieThrottle) throw error
          }
        }
      }

      if (!item?.sockets?.data)
        throw incomplete(`Bungie did not confirm the item identity and sockets for ${name} (${itemId}). Retry the preview.`)

      const piece: Piece = {
        slot,
        itemId,
        name: def.displayProperties?.name ?? slot,
        equipped: row.location === 'equipped' && row.characterId === characterId,
        channels: {},
      }

      for (const [index, s] of item.sockets.data.sockets.entries()) {
        if (s.isVisible === false || s.isEnabled === false || !s.plugHash) continue
        const current = cosmetic(s.plugHash)
        const initial = cosmetic(def.sockets?.socketEntries?.[index]?.singleInitialItemHash ?? 0)
        const kind = current?.kind ?? initial?.kind

        if (!kind) continue
        const choices = await socketChoices(client, def, item, profile, characterId, index, false)

        const options = choices.flatMap((c) => {
          const o = cosmetic(c.plugHash)

          return o?.kind === kind && c.source !== 'definition' && c.canInsert === true && !c.failureIndexes?.length ? [o] : []
        })

        piece.channels[kind] = { index, current: s.plugHash, options }
      }

      return piece
    }),
  )

  if (!pieces.length) throw Error('No equipped armor was returned.')
  return pieces
}

const browse = (pieces: Piece[], args: Request) => {
  const matches = new Map<number, { hash: number; kind: Kind; name: string; slots: Slot[] }>()
  const query = normalize(args.query ?? '')

  for (const piece of pieces)
    for (const kind of kinds) {
      if ((args.slot && piece.slot !== args.slot) || (args.kind && kind !== args.kind)) continue

      for (const o of piece.channels[kind]?.options ?? []) {
        if (!normalize(o.name).includes(query)) continue
        const entry = matches.get(o.hash) ?? { ...o, slots: [] as Slot[] }

        entry.slots.push(piece.slot)
        matches.set(o.hash, entry)
      }
    }

  const options = [...matches.values()].sort((a, b) => a.name.localeCompare(b.name) || a.hash - b.hash)
  const end = args.offset + args.limit

  return { total: options.length, options: options.slice(args.offset, end), nextOffset: end < options.length ? end : null }
}

export const fashion = async (
  client: BungieClient,
  store: Wardrobe,
  args: Request,
  apply?: (changes: SocketChange[], expected: Record<string, number>) => Promise<unknown>,
) => {
  const saved = (await store.readLooks()) ?? []
  const find = (name: string) => saved.find((p) => normalize(p.name) === normalize(name))

  if (args.action === 'list') return { presets: saved.map((p) => p.name) }

  if (args.action === 'delete') {
    const entry = args.name && find(args.name)

    if (!entry) throw Error('Specify an existing preset name.')
    await store.saveLooks(saved.filter((p) => p !== entry))
    return { deleted: entry.name }
  }

  const { characterId } = args

  if (!characterId) throw Error('Choose a character for this outfit.')
  if (args.action === 'apply' && !apply) throw new Refusal('PERMISSION_REQUIRED', 'Gear permission is required to apply fashion.')
  const source = args.preset ? find(args.preset) : undefined

  if (args.preset && !source) throw Error('Unknown fashion preset.')
  const pieces = await readPieces(client, args, characterId)

  if (args.action === 'options') return browse(pieces, args)
  const brief = [args.goal, args.subclass].filter(Boolean).join(' ')
  const ideas = brief ? designLook(pieces, brief) : {}
  const wanted: Look = {}

  for (const slot of slots) {
    const choices = {
      ...ideas[slot],
      ...source?.look[slot],
      ...(args.shader && pieces.some((p) => p.slot === slot) ? { shader: args.shader } : {}),
      ...args.pieces?.[slot],
    }

    if (Object.keys(choices).length) wanted[slot] = choices
  }

  const plan = planLook(pieces, wanted)

  if (brief && !Object.keys(ideas).length && !Object.keys(wanted).length) {
    plan.issues.push('No matching unlocked cosmetics. Search options or try a different theme.')
    plan.ready = false
  }

  const note = brief ? 'Suggested from set names and curated shader pairings. Unmatched pieces keep their current appearance.' : undefined

  if (args.action === 'save') {
    const name = args.name

    if (!name) throw Error('Name the outfit to save.')
    if (!plan.ready) return { ...plan, note, saved: false }
    const previous = find(name)

    if (previous && !args.overwrite) throw Error('That preset exists. Confirm overwrite or choose another name.')
    if (!previous && saved.length >= MAX_PRESETS) throw Error('Remove a preset before saving another. Limit 50.')
    await store.saveLooks([...saved.filter((p) => p !== previous), { name, look: plan.outfit }])
    return { saved: name, outfit: plan.outfit, note }
  }

  const equipped = pieces.every((p) => p.equipped)
  // Bind approval to both the old appearance and the exact new instance sockets.
  const bytes = new TextEncoder().encode(JSON.stringify([characterId, args.membershipId, plan.preview, plan.changes]))
  const approval = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))

  if (args.action === 'apply') {
    if (!equipped || !plan.ready || args.approval !== approval)
      throw Error('Preview the current equipped armor again and approve the exact changes before applying.')
    if (!plan.changes.length) return { complete: true, changed: 0 }
    const expected = Object.fromEntries(pieces.flatMap((p) => Object.values(p.channels).map((c) => [`${p.itemId}:${c.index}`, c.current])))

    return apply!(plan.changes, expected)
  }

  // Only a broad theme can delegate an alternate. A preset or explicit
  // shader always stays exact, as does a goal naming the shader itself.
  const alternatives =
    brief && !args.shader && !args.preset
      ? pieces.flatMap((piece) => {
          const channel = piece.channels.shader
          const hash = ideas[piece.slot]?.shader

          if (!channel || !hash || args.pieces?.[piece.slot]?.shader || normalize(brief).includes(normalize(cosmetic(hash)?.name ?? '')))
            return []
          const remaining = { ...piece, channels: { shader: { ...channel, options: channel.options.filter((o) => o.hash !== hash) } } }
          const fallbackShader = designLook([remaining], brief)[piece.slot]?.shader

          return fallbackShader ? [{ itemId: piece.itemId, socketIndex: channel.index, plugHash: hash, fallbackShader }] : []
        })
      : []

  return {
    ...plan,
    alternatives,
    note,
    equipped,
    approval: plan.ready && equipped && apply ? approval : undefined,
    next: !plan.ready
      ? 'Resolve the listed issues before applying.'
      : !equipped
        ? 'Merge sockets into the planned build. No items moved.'
        : !apply
          ? 'Gear permission required to apply.'
          : plan.changes.length
            ? 'After player approval repeat these inputs with action apply and the approval value.'
            : 'Already wearing this outfit.',
  }
}

// Adds an outfit's cosmetic sockets to a build. A cosmetic never replaces a socket the build already requires.
// Where the outfit allows a second-choice shader, the build keeps it so the queue can fall back.
export const dressBuild = (
  build: { itemIds: string[]; sockets: SocketChange[] },
  cosmetics: SocketChange[],
  alternatives: SocketChange[],
) => {
  for (const change of cosmetics) {
    const same = (s: SocketChange) => s.itemId === change.itemId && s.socketIndex === change.socketIndex
    const prior = build.sockets.find(same)

    if (prior && prior.plugHash !== change.plugHash) throw Error('Requested cosmetic conflicts with a required socket.')
    if (!prior) build.sockets.push(alternatives.find((s) => same(s) && s.plugHash === change.plugHash) ?? change)
    if (!build.itemIds.includes(change.itemId)) build.itemIds.push(change.itemId)
  }
}
