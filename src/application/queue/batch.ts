import { type Membership, PendingProfile } from '../../domain/game.ts'
import { type Operation, type Selection } from '../execution/operations.ts'
import { type VaultMove } from '../planning/vault.ts'
import type { receipt, summary } from './receipt.ts'

export const BATCH_TTL_MS = 900_000
export const BATCH_VERSION = 2
// How long a status call waits for the queue to move before answering.
export const STATUS_WAIT_SECONDS = 18

export class PreviewBlocked extends Error {
  constructor(readonly details: object) {
    super('Resolve the listed preview issues before starting a collection.')
  }
}
export type BatchInput = Omit<Selection, 'characterId'> & { label?: string }
export type Action = 'start' | 'pause' | 'resume' | 'cancel' | 'skip' | 'revise'
export type BatchTools = {
  preview(member: Membership, characterId: string, builds: BatchInput[], keep?: string[], nextBuilds?: BatchInput[]): Promise<unknown>
  status(id?: string, waitSeconds?: number): Promise<ReturnType<typeof summary>>
  control(
    id: string,
    action: Action,
    expectedRun?: string,
    approveVaultMoves?: boolean,
    replacement?: BatchInput,
  ): Promise<ReturnType<typeof summary>>
  task(
    id: string,
    cancel: boolean,
    choice?: string,
  ): Promise<
    | (ReturnType<typeof receipt> & {
        awaitingChoice?: boolean
        requestedAction?: string
      })
    | undefined
  >
  checkIdle(target?: { membershipId: string; characterId: string; slot: number }): Promise<void>
}
export type Timings = Record<string, { calls: number; ms: number; errors: number; staleReads?: number }>
export type BatchEntry = {
  id: string
  label: string
  slot: number
  stage: string
  status: string
  vaultMoves?: VaultMove[]
  automaticMoves?: VaultMove[]
  vaulted?: string[]
  socketCount: number
  changed: number
  attempts: number
  waits: number
  lastProfile?: { components: string; mintedAt?: string; readAt: number }
  profileFailure?: { components: string; message: string; consecutive: number }
  freshness?: PendingProfile['details']
  writes?: Operation['writes']
  socketErrors?: Operation['socketErrors']
  waitLog?: {
    stage: string
    reason: string
    started: number
    scheduledMs: number
    elapsedMs?: number
    freshness?: PendingProfile['details']
    components?: string
  }[]
  sourceChanges?: import('../execution/swaps.ts').SourceChange[]
  substitutions?: import('../planning/replacements.ts').Swap[]
  proposedMoves?: VaultMove[]
  vaultReview?: boolean
  recovery?: string
  priorSocketRead?: boolean
  pendingSockets?: number
  leastPending?: number
  progressAt?: number
  progressKey?: string
  check?: {
    observed?: Operation['latestGear']
    freshReads?: number
    equips?: Operation['equips']
    snapshotSent: boolean
    expectedIds: string[]
    kind: 'rejected' | 'readback' | 'throttle' | 'continuing' | 'blocked' | 'confirmed'
  }
  shaderSwaps?: Operation['shaderSwaps']
  detailChecks?: number
  nextDetailCheck?: number
  detailError?: string
  submittedAt?: number
  confirmedMint?: string
  verifiedPlugs?: number
  unreportedPlugs?: number
  timing: Timings
  started?: number
  ended?: number
  reason?: string
}
export type Batch = {
  id: string
  since: number
  member: Membership
  characterId: string
  status: 'preview' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled'
  entries: BatchEntry[]
  index: number
  created: number
  expires: number
  version?: typeof BATCH_VERSION
  conflictSlot?: number
  secondBatchAt?: number
  metricBaseline?: { confirmed: number; retries: number; stale: number; timing?: Timings }
  keep?: string[]
  previousConfirmed?: number[]
  skipped?: number[]
  vaultApproved?: boolean
  makeRoom?: boolean
  next: number
  reason?: string
  started?: number
  finished?: number
  previewTiming: Timings
  run?: { id: string; created: number; updated: number }
}

export const stopBatch = (batch: Batch, status: 'blocked' | 'paused' | 'cancelled' | 'completed', reason?: string) => {
  batch.status = status
  batch.reason = reason
  batch.finished = Date.now()
  batch.expires = Math.min(batch.expires, Date.now() + BATCH_TTL_MS)
}
