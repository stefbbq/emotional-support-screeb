import { ItemType } from '../../domain/enums.ts'
import { type BungieClient, type Definition } from '../../domain/game.ts'
import {
  type GearProfile,
  type ItemDetails,
  type ItemStats,
  type Plug,
  gearSummary,
  itemDefinition,
} from '../../domain/inventory/inventory.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { nextOffset, pageOf } from '../../shared/paging.ts'

const MAX_STATS = 18
const MAX_PERK_DESCRIPTIONS = 3
const MAX_ROLLED_CHOICES = 24

const namedStats = async (client: BungieClient, stats?: ItemStats) => {
  if (!stats) return []
  return Promise.all(
    Object.values(stats.stats)
      .slice(0, MAX_STATS)
      .map(async ({ statHash, value }) => ({
        hash: statHash,
        name: (await client.definition('DestinyStatDefinition', statHash))?.displayProperties?.name,
        value,
      })),
  )
}

export type SocketChoice = {
  plugHash: number
  canInsert?: boolean
  failureIndexes?: number[]
  source: 'installed' | 'item' | 'unlocks' | 'definition'
}
export type SocketChange = {
  itemId: string
  socketIndex: number
  plugHash: number
  fallbackShader?: number
}

const liveChoices = (options: Plug[], source: 'item' | 'unlocks'): SocketChoice[] => {
  return options.map((plug) => ({
    plugHash: plug.plugItemHash,
    canInsert: plug.canInsert,
    failureIndexes: plug.insertFailIndexes?.length ? plug.insertFailIndexes : undefined,
    source,
  }))
}

export const socketChoices = async (
  client: BungieClient,
  definition: Definition,
  item: ItemDetails,
  profile: GearProfile,
  characterId: string,
  index: number,
  resolveManifest = true,
) => {
  const current = item.sockets?.data?.sockets[index]?.plugHash
  const entry = definition.sockets?.socketEntries?.[index]
  const local = item.reusablePlugs?.data?.plugs[String(index)] ?? []
  const candidates = liveChoices(local, 'item')
  const shared = entry?.reusablePlugSetHash

  const liveSets = shared
    ? [profile.profilePlugSets?.data?.plugs[shared], profile.characterPlugSets?.data?.[characterId]?.plugs[shared]].flatMap(
        (set) => set ?? [],
      )
    : []

  // A random roll's manifest describes the entire perk pool. Only instance data confirms that roll.
  if (definition.itemType !== ItemType.Weapon) candidates.push(...liveChoices(liveSets, 'unlocks'))
  const fixed = [entry?.singleInitialItemHash, ...(entry?.reusablePlugItems ?? []).map((plug) => plug.plugItemHash)]

  if (resolveManifest && shared && !local.length && !liveSets.length && definition.itemType !== ItemType.Weapon) {
    const set = await client.definition('DestinyPlugSetDefinition', shared)

    fixed.push(...(set?.reusablePlugItems ?? []).map((plug) => plug.plugItemHash))
  }

  for (const hash of fixed) {
    if (hash) candidates.push({ plugHash: hash, source: 'definition' })
  }

  const unique = new Map<number, SocketChoice>()

  for (const choice of candidates) {
    const previous = unique.get(choice.plugHash)

    if (!previous || (choice.canInsert === true && previous.source === 'unlocks')) unique.set(choice.plugHash, choice)
  }

  if (current) unique.set(current, { plugHash: current, canInsert: true, source: 'installed' })
  // Shared unlock sets also include disabled subclass sockets. Their plug
  // eligibility alone cannot tell us whether that socket is usable.
  const socket = item.sockets?.data?.sockets[index]
  const disabled = socket?.isEnabled === false || socket?.isVisible === false

  return [...unique.values()].map((choice) => (disabled || choice.failureIndexes?.length ? { ...choice, canInsert: false } : choice))
}

// Failure indexes refer to rules on this particular plug. Their meaning varies by plug.
export const insertionFailures = async (client: BungieClient, choice: SocketChoice) => {
  if (!choice.failureIndexes?.length) return
  const definition = await client.definition(itemDefinition, choice.plugHash).catch(() => undefined)
  const rules = definition?.plug?.insertionRules
  const messages = choice.failureIndexes.flatMap((index) => rules?.[index]?.failureMessage?.trim() || [])

  return messages.length ? [...new Set(messages)] : undefined
}

export const describePlug = async (client: BungieClient, hash?: number | null) => {
  if (!hash) return null
  // Resolve manifest-backed names without a separate remote request per rolled perk.
  const known = catalogPlug(hash)

  if (known?.name && known.effect && /trait|intrinsic|aspect|fragment|grenade|ability|weapon perk/i.test(known.type))
    return { plugHash: hash, name: known.name, type: known.type, description: known.effect, category: known.category }
  const plug = await client.definition(itemDefinition, hash)
  let description = plug?.displayProperties?.description

  if (!description && /aspect|fragment|ability|trait|intrinsic|artifact/i.test(plug?.itemTypeDisplayName ?? '')) {
    for (const perk of plug?.perks?.slice(0, MAX_PERK_DESCRIPTIONS) ?? []) {
      description = (await client.definition('DestinySandboxPerkDefinition', perk.perkHash))?.displayProperties?.description
      if (description) break
    }
  }

  return {
    plugHash: hash,
    name: plug?.displayProperties?.name || known?.name,
    type: plug?.itemTypeDisplayName || known?.type,
    description,
    category: plug?.plug?.plugCategoryIdentifier,
    energyCost: plug?.plug?.energyCost?.energyCost,
  }
}

export const inspectItem = async (
  client: BungieClient,
  definition: Definition,
  item: ItemDetails,
  profile: GearProfile,
  target: string,
  args: { socketIndex?: number; offset: number; limit: number },
) => {
  const sockets = item.sockets?.data?.sockets ?? []
  const base = item.item?.data

  if (!base) throw new Error('Bungie did not return that item.')
  const summary = gearSummary(base, definition, item.instance?.data)
  const stats = namedStats(client, item.stats?.data)
  const socketIndex = args.socketIndex

  if (socketIndex !== undefined) {
    const socket = sockets[socketIndex]

    if (!socket) throw new Error(`Bungie did not report socket ${socketIndex} on this item.`)
    const options = await socketChoices(client, definition, item, profile, target, socketIndex)
    const page = pageOf(options, args)

    const [current, optionsPage] = await Promise.all([
      describePlug(client, socket.plugHash),
      Promise.all(
        page.map(async (choice) => {
          const [plug, failureReasons] = await Promise.all([describePlug(client, choice.plugHash), insertionFailures(client, choice)])

          return { ...plug, ...choice, failureReasons }
        }),
      ),
    ])

    return {
      item: summary,
      stats: await stats,
      socketIndex,
      visible: socket.isVisible,
      enabled: socket.isEnabled,
      current,
      options: optionsPage,
      nextOffset: nextOffset(options.length, args),
    }
  }

  const visible = sockets.map((socket, index) => ({ socket, index })).filter(({ socket }) => socket.isVisible !== false)
  const selected = pageOf(visible, args)
  // Resolve every current plug and a bounded number of weapon alternatives within a Worker request.
  const selectedHashes = new Set(selected.flatMap(({ socket }) => (socket.plugHash ? [socket.plugHash] : [])))

  const choicesBySocket = await Promise.all(
    selected.map(({ index }) => socketChoices(client, definition, item, profile, target, index, false)),
  )

  const rolledChoices = choicesBySocket.map((choices) =>
    definition.itemType === ItemType.Weapon ? choices.filter(({ source }) => source === 'item') : [],
  )

  for (const { plugHash } of rolledChoices.flat()) {
    if (selectedHashes.size >= MAX_ROLLED_CHOICES) break
    selectedHashes.add(plugHash)
  }

  const plugs = new Map(await Promise.all([...selectedHashes].map(async (hash) => [hash, await describePlug(client, hash)] as const)))

  const rows = selected.map(({ socket, index }, position) => ({
    socketIndex: index,
    enabled: socket.isEnabled,
    current: plugs.get(socket.plugHash ?? 0) ?? null,
    alternatives: choicesBySocket[position].filter((choice) => choice.source !== 'installed').length,
    rolledOptions: rolledChoices[position].map(({ plugHash, canInsert }) => ({
      plugHash,
      name: plugs.get(plugHash)?.name ?? catalogPlug(plugHash)?.name,
      canInsert,
    })),
  }))

  return {
    item: summary,
    stats: await stats,
    sockets: rows,
    nextOffset: nextOffset(visible.length, args),
  }
}
