import { ErrorCode } from '../../domain/enums.ts'
import { Refusal } from '../../shared/refusal.ts'
import type { Write } from '../../domain/actions.ts'
import type { VaultMove } from '../planning/vault.ts'
import { type BungieClient, BungieRejection, BungieThrottle, type Membership } from '../../domain/game.ts'
import type { SocketChange } from '../planning/sockets.ts'
import type { Appearance, PresetIds } from './loadouts.ts'

const JOURNAL_TTL_MS = 900_000

// Bungie refusing the same transfer for lack of room this many times ends the retries.
export const MAX_SPACE_REJECTIONS = 2

export type Selection = {
  activity?: string
  artifact?: 'auto' | 'keep'
  characterId: string
  itemIds: string[]
  sockets: SocketChange[]
  slot?: number
  overwrite: boolean
  appearance?: Appearance
  expectedSubclass?: string
  replacements?: Array<{ equippedId: string; replacementId: string }>
}
export type EquipAttempt = {
  characterId: string
  phase: 'release' | 'equip'
  items: { itemId: string; name?: string; code?: number; attempt: number }[]
}
export type Observation = {
  characterId: string
  slots: Record<string, string>
  mintedAt?: string
  readAt: number
}
export type Operation = {
  gearPlan?: import('../planning/replacements.ts').GearPlan
  vaultMoves?: VaultMove[]
  makeRoom?: boolean
  automaticMoves?: VaultMove[]
  spaceRejections?: Record<string, number>
  protectedIds?: string[]
  futureIds?: string[]
  lastWriteAt?: number
  vaulted?: string[]
  equips?: EquipAttempt[]
  startGear?: Record<string, string>
  latestGear?: Observation
  freshReads?: number
  earliestMint?: string
  profileMint?: string
  verifyOnly?: boolean
  reconcileDirect?: boolean
  gearConflict?: string
  batchId?: string
  retryAfterMs?: number
  expiresAt: number
  membershipId: string
  selection: Selection
  sources?: Record<string, string>
  socketHistory?: Record<string, number[]>
  previousPlugs?: Record<string, number | null>
  writes: Record<string, 'sent' | 'accepted'>
  savedItems?: string[]
  beforeSnapshot?: string
  approvedForeground?: boolean
  shaderSwaps?: Array<SocketChange & { replacement: number; reason: string }>
  presets?: PresetIds
  submittedAt?: number
  beforeMint?: string
  customization?: boolean
  completed?: boolean
}
export type OperationStorage = {
  beforeWrite?(key: string): Promise<void>
  recentPlans?(): Promise<Operation[]>
  getPlan(id: string): Promise<Operation | undefined>
  storePlan(id: string, value: Operation): Promise<void>
}

export const fingerprint = async (value: unknown) => {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))).toString('base64url')
}

// Record intent before dispatch. Even a disconnect between the POST and its response must
// not cause another write. A later invocation can reconcile it by reading Bungie.
export type Journal = { readonly id: string; readonly data: Operation; readonly storage: OperationStorage }

export const openJournal = (id: string, data: Operation, storage: OperationStorage): Journal => ({ id, data, storage })

// The player's other unexpired plans for this character that have already sent a loadout save.
export const recentSaves = async ({ data, storage }: Journal) => {
  return ((await storage.recentPlans?.()) ?? []).filter(
    (p) =>
      p.membershipId === data.membershipId &&
      p.selection.characterId === data.selection.characterId &&
      p.expiresAt > Date.now() &&
      p.writes.save,
  )
}

export const persist = async ({ id, data, storage }: Journal) => {
  if (Date.now() >= data.expiresAt) throw new Refusal('STALE_REVISION', 'Build expired. Preview the current gear again.')
  await storage.storePlan(id, data)
}

// Copies Bungie's per-item equip codes onto the attempt. A missing or ambiguous row leaves the item uncertain.
const recordEquipCodes = (equip: EquipAttempt, response: unknown) => {
  const rows = (response as { equipResults?: { itemInstanceId: string; equipStatus: number }[] })?.equipResults

  for (const item of equip.items) {
    const matches = Array.isArray(rows) ? rows.filter((r) => r?.itemInstanceId === item.itemId) : []
    const code = matches.length === 1 && matches[0].equipStatus

    if (typeof code === 'number' && Number.isSafeInteger(code) && code > 0) item.code = code
  }
}

export const send = async <T>(journal: Journal, client: BungieClient, key: string, write: Write, equip?: EquipAttempt) => {
  const { data, storage } = journal

  if (data.writes[key]) throw new Error(`Waiting for Bungie to confirm ${key}. Check live state before retrying.`)
  if ((data.spaceRejections?.[key] ?? 0) >= MAX_SPACE_REJECTIONS)
    throw new Error('Bungie rejected the transfer twice (1642). Revise the plan to free space.')
  await storage.beforeWrite?.(key)
  data.lastWriteAt = Date.now()
  if (key === 'save') data.submittedAt = data.lastWriteAt
  delete data.retryAfterMs
  data.writes[key] = 'sent'
  if (equip) (data.equips ??= []).push(equip)
  await persist(journal)

  try {
    const response = await client.request<T>(write.path, write.body)

    if (equip) {
      recordEquipCodes(equip, response)
      // Only the per-item outcomes describe an equip. A missing result remains uncertain.
      delete data.writes[key]
    } else data.writes[key] = 'accepted'
    await persist(journal)
    return response
  } catch (error) {
    if (error instanceof BungieThrottle || error instanceof BungieRejection) {
      if (error instanceof BungieThrottle) data.retryAfterMs = error.retryAfterMs

      if (error instanceof BungieRejection && error.code === ErrorCode.NoRoomInDestination) {
        const counts = (data.spaceRejections ??= {})

        counts[key] = (counts[key] ?? 0) + 1
      }

      delete data.writes[key]
      if (equip) data.equips!.pop()
      await persist(journal)
    }

    throw error
  }
}

export const dispatch = <T>(client: BungieClient, journal: Journal | undefined, key: string, write: Write) => {
  return journal ? send<T>(journal, client, key, write) : client.request<T>(write.path, write.body)
}

export const operation = async (
  storage: OperationStorage,
  membership: Membership,
  selection?: Selection,
  planId?: string,
  direct: boolean | 'customize' | 'equip' | 'deposit' | 'withdraw' | 'sockets' | 'loadout' = false,
  newPreview = false,
) => {
  const id = planId ?? (newPreview ? crypto.randomUUID() : await fingerprint([membership.membershipId, direct, selection]))
  const saved = await storage.getPlan(id)

  if (saved && saved.expiresAt > Date.now() && saved.membershipId === membership.membershipId) {
    if (selection && JSON.stringify(selection) !== JSON.stringify(saved.selection))
      throw new Error('Build changed. Preview the new selection.')
    return openJournal(id, saved, storage)
  }

  if (planId || !selection) throw new Refusal('STALE_REVISION', 'Unknown or expired build. Preview it again for this account.')
  return openJournal(id, { expiresAt: Date.now() + JOURNAL_TTL_MS, membershipId: membership.membershipId, selection, writes: {} }, storage)
}
