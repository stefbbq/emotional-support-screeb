import { ErrorCode } from '../../domain/enums.ts'
import { actions } from '../../domain/actions.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership } from '../../domain/game.ts'
import { type GearProfile, gearSlots } from '../../domain/inventory/inventory.ts'
import { type EquipAttempt, type Journal, type Operation, send } from './operations.ts'

// PlatformErrorCodes. Retry only a definite rejection with rechecked prerequisites.
const MAX_EQUIP_ATTEMPTS = 2

const messages: Record<number, string> = {
  [ErrorCode.ItemNotFound]: 'item not found on character',
  [ErrorCode.CannotEquip]: 'item cannot be equipped',
  [ErrorCode.UniqueEquipLimit]: 'unique equip limit',
  [ErrorCode.MustEquipInGame]: 'must equip in game',
  [ErrorCode.GameServerThrottle]: 'game server throttle',
}

export const observation = (profile: GearProfile, characterId: string) => {
  const items = profile.characterEquipment?.data?.[characterId]?.items

  if (!items) throw new Error('Bungie did not report the equipped gear.')
  const slots: Record<string, string> = {}

  for (const i of items) if (gearSlots[i.bucketHash] && i.itemInstanceId) slots[gearSlots[i.bucketHash]] = i.itemInstanceId
  return { characterId, slots, mintedAt: profile.responseMintedTimestamp, readAt: Date.now() }
}

// Older snapshots never replace newer evidence. For timestamps that cannot
// establish ordering, require a second consistent observation after a conflict.
export const observeGear = (op: Operation, profile: GearProfile) => {
  const current = observation(profile, op.selection.characterId)
  const previous = op.latestGear
  const time = Date.parse(current.mintedAt ?? '')
  const last = Date.parse(previous?.mintedAt ?? '')

  if (op.earliestMint && time < Date.parse(op.earliestMint)) return false
  const key = JSON.stringify(Object.entries(current.slots).sort())

  if (time < last || (previous && Number.isFinite(last) && !Number.isFinite(time))) return false

  if (previous && !(time > last) && key !== JSON.stringify(Object.entries(previous.slots).sort()) && op.gearConflict !== key) {
    op.gearConflict = key
    return false
  }

  delete op.gearConflict
  if (Number.isFinite(time) && (!Number.isFinite(last) || time > last)) op.freshReads = (op.freshReads ?? 0) + 1
  op.latestGear = current
  return true
}

export const started = (op: Operation, characterId: string) => {
  return !!op.writes[`equip:${characterId}`] || !!op.equips?.some((a) => a.characterId === characterId)
}

type Target = { itemId: string; name?: string; slot: string; from: string }
export type EquipOutcome = {
  complete: boolean
  pending?: boolean
  reason?: string
  results: EquipAttempt['items']
}

export const sendEquipment = async (
  client: BungieClient,
  member: Membership,
  characterId: string,
  plan: Target[],
  release: string[],
  journal: Journal,
): Promise<EquipOutcome> => {
  const { data } = journal
  const prior = (data.equips ?? []).filter((a) => a.characterId === characterId).flatMap((a) => a.items)
  const phase = release.length ? 'release' : 'equip'
  const missing = plan.filter((p) => p.from !== 'equipped' && (!release.length || release.includes(p.itemId)))
  const items: EquipAttempt['items'] = []
  const pending: string[] = []

  for (const p of missing) {
    const last = prior.findLast((r) => r.itemId === p.itemId)
    const name = p.name ?? p.itemId

    if (data.writes[`equip:${characterId}`] || (last && (last.code === undefined || last.code === 1))) {
      pending.push(name + (last?.code === 1 ? ' accepted' : ' delivery uncertain'))
      continue
    }

    if (last && (!retryable(last) || last.attempt >= MAX_EQUIP_ATTEMPTS)) return refusal(last, prior)
    items.push({ itemId: p.itemId, name, attempt: (last?.attempt ?? 0) + 1 })
  }

  if (pending.length)
    return {
      complete: false,
      pending: true,
      results: prior,
      reason: `${pending.join(', ')}. Checking equipped items without repeating the request.`,
    }
  if (!items.length) return { complete: true, results: prior }
  const attempt: EquipAttempt = { characterId, phase, items }

  try {
    await send(
      journal,
      client,
      `equip:${characterId}:${data.equips?.length ?? 0}`,
      { path: actions.equip, body: { characterId, membershipType: member.membershipType, itemIds: items.map((p) => p.itemId) } },
      attempt,
    )
  } catch (error) {
    if (error instanceof BungieThrottle || error instanceof BungieRejection || !data.equips?.includes(attempt)) throw error
    return {
      complete: false,
      pending: true,
      results: items,
      reason: `Delivery uncertain for ${items.map((i) => i.name ?? i.itemId).join(', ')}. Checking equipment only.`,
    }
  }

  const rejected = items.filter((i) => i.code !== undefined && i.code !== 1)
  const stop = rejected.find((i) => !retryable(i) || i.attempt >= MAX_EQUIP_ATTEMPTS)

  if (stop || rejected.length) return refusal(stop ?? rejected[0], items)
  const uncertain = items.filter((i) => i.code === undefined)

  if (uncertain.length)
    return {
      complete: false,
      pending: true,
      results: items,
      reason: `No unambiguous equip result for ${uncertain.map((i) => i.name ?? i.itemId).join(', ')}. Checking equipment only.`,
    }
  return { complete: true, results: items }
}

type Result = EquipAttempt['items'][number]

const retryable = (i: Result) => {
  return i.code === ErrorCode.UniqueEquipLimit || i.code === ErrorCode.ItemNotFound || i.code === ErrorCode.GameServerThrottle
}

const refusal = (item: Result, results: Result[]): EquipOutcome => {
  const pending = retryable(item) && item.attempt < MAX_EQUIP_ATTEMPTS

  return {
    complete: false,
    pending,
    results,
    reason: `${item.name ?? item.itemId} refused (${item.code}, ${messages[item.code!] ?? 'Bungie error'}). ${
      pending ? 'Rechecking equipment before one targeted retry.' : 'Check this item or preview a replacement.'
    }`,
  }
}
