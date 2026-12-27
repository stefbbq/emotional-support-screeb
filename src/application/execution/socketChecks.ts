// Decides whether one requested plug can go into its socket, and why not when it cannot.
import { ClassType, ItemType } from '../../domain/enums.ts'
import type { BungieClient } from '../../domain/game.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import {
  type GearProfile,
  type ItemDetails,
  artifactBucket,
  itemDefinition,
  type requireCharacter,
} from '../../domain/inventory/inventory.ts'
import { armorMod } from '../planning/armor.ts'
import { type SocketChange, insertionFailures, socketChoices } from '../planning/sockets.ts'
import type { Journal } from './operations.ts'

const MAX_ALTERNATIVES = 4
const configurable: readonly number[] = [ItemType.Armor, ItemType.Weapon, ItemType.Subclass]

export const socketKey = (change: SocketChange) => {
  return `socket:${change.itemId}:${change.socketIndex}`
}

type Definition = Parameters<typeof socketChoices>[1]
type Choice = Awaited<ReturnType<typeof socketChoices>>[number]
type Socket = NonNullable<NonNullable<ItemDetails['sockets']>['data']>['sockets'][number]

export type SocketCheck = {
  client: BungieClient
  profile: GearProfile
  characterId: string
  changes: SocketChange[]
  plannedItems: string[]
  operation?: Journal['data']
  target: ReturnType<typeof requireCharacter>
  loaded: Map<string, { item: ItemDetails; definition?: Definition }>
}

type Plug = SocketCheck & { change: SocketChange; item: ItemDetails; definition: Definition; name?: string; socket: Socket; choice: Choice }

const refuse = <T extends object>(problem: T) => ({ kind: 'problem' as const, problem })

const subclassProblem = async (p: Plug) => {
  const { client, profile, characterId, changes, change, item, definition, name, socket, choice } = p
  const row = { item, definition }
  const plug = catalogPlug(change.plugHash)
  const label = plug?.name ?? `Subclass option ${change.plugHash}`
  const fragment = plug?.category.endsWith('.fragments') && !label.startsWith('Empty ')
  const sockets = row.item.sockets?.data?.sockets ?? []

  if (socket.isEnabled === false || (fragment && socket.isEnabled !== true)) {
    let alternative

    for (const [index, s] of sockets.entries()) {
      if (
        s.isEnabled !== true ||
        !s.isVisible ||
        !s.plugHash ||
        !catalogPlug(s.plugHash)?.name.startsWith('Empty ') ||
        changes.some((c) => c.itemId === change.itemId && c.socketIndex === index)
      )
        continue
      const choices = await socketChoices(client, row.definition, row.item, profile, characterId, index, false)

      if (
        choices.some(
          (c) => c.plugHash === change.plugHash && c.canInsert === true && !c.failureIndexes?.length && c.source !== 'definition',
        )
      ) {
        alternative = { ...change, socketIndex: index }
        break
      }
    }

    return refuse({
      ...change,
      name,
      alternative,
      reason: `${label} needs an enabled socket.${
        alternative
          ? ` Preview empty socket ${alternative.socketIndex} instead.`
          : ' Check the equipped aspects and available fragment slots.'
      }`,
    })
  }

  if (
    fragment &&
    (sockets.some((s, index) => index !== change.socketIndex && s.isEnabled && s.plugHash === change.plugHash) ||
      changes.some((c) => c.itemId === change.itemId && c.socketIndex !== change.socketIndex && c.plugHash === change.plugHash))
  ) {
    return refuse({ ...change, name, reason: `${label} already occupies another socket or was requested twice.` })
  }

  if (!choice.canInsert || choice.failureIndexes?.length || choice.source === 'definition') {
    const reasons = await insertionFailures(client, choice)

    return refuse({
      ...change,
      name,
      failureIndexes: choice.failureIndexes,
      reason: reasons ? `${label}: ${reasons.join(', ')}` : `${label} is locked or unverified in this socket.`,
    })
  }

  return undefined
}

const artifactProblem = async (p: Plug) => {
  const { client, profile, characterId, changes, plannedItems, change, item, definition, name, socket, choice } = p
  const row = { item, definition }
  const plug = await client.definition(itemDefinition, change.plugHash)

  const equipped = profile.characterEquipment?.data?.[characterId]?.items.some(
    (i) => i.bucketHash === artifactBucket && i.itemInstanceId === change.itemId,
  )

  if (
    (!equipped && !plannedItems.includes(change.itemId)) ||
    row.item.item?.data?.itemInstanceId !== change.itemId ||
    socket.isEnabled !== true ||
    plug?.plug?.plugCategoryIdentifier !== 'artifact_perks' ||
    choice.source === 'definition' ||
    choice.canInsert !== true ||
    choice.failureIndexes?.length
  ) {
    return refuse({ ...change, name, reason: 'Use an enabled artifact socket and a perk Bungie marks as available on this character.' })
  }

  const empty = row.definition.sockets?.socketEntries?.[change.socketIndex]?.singleInitialItemHash

  if (
    empty !== change.plugHash &&
    (changes.some(
      (other) => other.itemId === change.itemId && other.socketIndex !== change.socketIndex && other.plugHash === change.plugHash,
    ) ||
      row.item.sockets?.data?.sockets.some((s, i) => s.plugHash === change.plugHash && i !== change.socketIndex))
  ) {
    return refuse({ ...change, name, reason: 'That artifact perk already occupies another socket. Clear it before moving it.' })
  }

  return undefined
}

// A previewed no-op never authorizes an insert. GetItem may still show an
// older aspect with a duplicate/locked flag for the one already equipped.
// Use the equipped instance only for this socket. The save guard still
// verifies the entire approved selection, including unchanged plugs.
const unchangedSubclass = (p: SocketCheck, change: SocketChange, item: ItemDetails, observed: Socket) => {
  const { profile, characterId, operation: op } = p
  const key = socketKey(change)

  if (!op || op.writes[key] || op.previousPlugs?.[key] !== change.plugHash) return
  const equipped = profile.characterEquipment?.data?.[characterId]?.items.find((i) => i.itemInstanceId === change.itemId)

  if (!equipped || item.item?.data?.itemInstanceId !== change.itemId || equipped.itemHash !== item.item.data.itemHash) return
  const live = profile.itemComponents?.sockets?.data?.[change.itemId]?.sockets[change.socketIndex]

  if (!live || observed.isEnabled === false) return
  const label = catalogPlug(change.plugHash)?.name ?? 'Subclass selection'
  const mint = Date.parse(profile.responseMintedTimestamp ?? '')

  if (live.plugHash === observed.plugHash && live.plugHash !== change.plugHash)
    return refuse({
      ...change,
      reason: `${label} changed in socket ${change.socketIndex} after preview. Preview the current subclass again.`,
    })
  if (live.plugHash === observed.plugHash && live.isEnabled !== false && live.isVisible !== false) return
  if (live.plugHash === change.plugHash && live.isEnabled === true && live.isVisible !== false && mint > (op.lastWriteAt ?? 0))
    return { kind: 'installed' as const, socket: live }
  return { kind: 'lagging' as const, lagging: `Rechecking conflicting readings for ${label} in socket ${change.socketIndex}.` }
}

export const checkChange = async (p: SocketCheck, change: SocketChange) => {
  const { client, profile, characterId, target, loaded } = p
  const history = p.operation?.socketHistory
  const row = loaded.get(change.itemId)
  const name = row?.definition?.displayProperties?.name
  let socket = row?.item.sockets?.data?.sockets[change.socketIndex]
  const artifact = row?.definition?.inventory?.bucketTypeHash === artifactBucket

  if (!row?.definition || (!artifact && !configurable.includes(row.definition.itemType ?? 0))) {
    return refuse({ ...change, name, reason: 'Choose weapon, armor, artifact or subclass gear on the selected character.' })
  }

  if (
    row.definition.classType !== undefined &&
    row.definition.classType < ClassType.Unknown &&
    row.definition.classType !== target.classType
  ) {
    return refuse({ ...change, name, reason: 'This item is for a different class.' })
  }

  if (!socket || socket.isVisible === false) {
    return refuse({ ...change, name, reason: 'This socket is unavailable. Equip any prerequisite aspects first and inspect it again.' })
  }

  if (row.definition.itemType === ItemType.Subclass) {
    const unchanged = unchangedSubclass(p, change, row.item, socket)

    if (unchanged?.kind === 'installed') socket = unchanged.socket
    else if (unchanged) return unchanged
  }

  const options: Choice[] =
    socket.plugHash === change.plugHash && socket.isEnabled === true
      ? [{ plugHash: change.plugHash, canInsert: true, source: 'installed' }]
      : await socketChoices(client, row.definition, row.item, profile, characterId, change.socketIndex)

  const choice = options.find(({ plugHash }) => plugHash === change.plugHash)

  if (!choice) {
    const alternatives = options
      .filter((o) => o.canInsert === true && o.source !== 'installed')
      .slice(0, MAX_ALTERNATIVES)
      .map((o) => ({ plugHash: o.plugHash, source: o.source }))

    return refuse({
      ...change,
      name,
      alternatives,
      reason: 'Bungie did not list this option on the owned item or its socket. Check the roll, unlock, and socket index.',
    })
  }

  // A recent queue entry can leave a stale duplicate flag in a shared
  // unlock set even after its old plug is no longer installed.
  if (
    choice.canInsert === false &&
    choice.failureIndexes?.length === 1 &&
    choice.failureIndexes[0] === 1 &&
    history?.[socketKey(change)]?.includes(change.plugHash) &&
    !row.item.sockets?.data?.sockets.some((s) => s.plugHash === change.plugHash)
  ) {
    return {
      kind: 'lagging' as const,
      lagging: `Rechecking availability of a previous selection on ${name ?? change.itemId}, socket ${change.socketIndex}.`,
    }
  }

  const plug = { ...p, change, item: row.item, definition: row.definition, name, socket, choice }

  if (row.definition.itemType === ItemType.Subclass) {
    const refused = await subclassProblem(plug)

    if (refused) return refused
  }

  if (artifact) {
    const refused = await artifactProblem(plug)

    if (refused) return refused
  }

  const style = cosmetic(change.plugHash)

  if (
    row.definition.itemType === ItemType.Armor &&
    style &&
    socket.plugHash !== change.plugHash &&
    (socket.isEnabled === false ||
      choice.source === 'definition' ||
      choice.canInsert !== true ||
      choice.failureIndexes?.length ||
      style.kind !== cosmetic(socket.plugHash ?? 0)?.kind)
  ) {
    return refuse({ ...change, name, reason: 'This armor cosmetic is locked, incompatible or unverified. Preview the outfit again.' })
  }

  const before = armorMod(socket.plugHash),
    after = armorMod(change.plugHash)

  const mod =
    row.definition.itemType === ItemType.Armor && after && before
      ? { from: before.name, to: after.name, cost: after.cost, delta: after.cost - before.cost }
      : undefined

  if (
    mod &&
    socket.plugHash !== change.plugHash &&
    (choice.source === 'definition' || choice.canInsert !== true || choice.failureIndexes?.length || socket.isEnabled === false)
  ) {
    return refuse({ ...change, name, reason: 'The armor mod is not currently insertable on this item.' })
  }

  return {
    kind: 'entry' as const,
    entry: {
      ...change,
      name,
      mod,
      previousPlug: socket.plugHash ?? null,
      canInsert: choice.canInsert,
      failureIndexes: choice.failureIndexes,
      alreadyInstalled: socket.plugHash === change.plugHash,
    },
  }
}
