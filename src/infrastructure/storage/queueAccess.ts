// Where a queue is stored, and the encrypted reference to the access grant it runs under.
import { AES_GCM_IV_BYTES } from '../../shared/runtime.ts'
import { type BungieClient } from '../../domain/game.ts'
import { type Batch } from '../../application/queue/batch.ts'
import type { BatchRunner } from './batchRunner.ts'

const AES_KEY_BYTES = 32

export const key = 'buildQueue'
export const accessKey = 'buildQueueAccess'
export const signalKey = 'buildQueueStop'
export type StoredAccess = { encrypted: string; grantId: string; expiresAt: number }
export type Signal = { id: string; run?: string; action: 'pause' | 'cancel' }

export type QueueContext = {
  runner: BatchRunner
  since: number
  client: BungieClient
  token: string
  canWrite: boolean
  get: (id?: string) => Promise<Batch>
  check: () => Promise<void>
}

// A short-lived encrypted reference to the original MCP access grant. Never persist
// a Bungie token or refresh token. Revalidate the grant on every alarm.
export const cipher = async (secret: string, batch: Batch, value: string, encrypt: boolean) => {
  const raw = Buffer.from(secret, 'base64url')

  if (raw.length !== AES_KEY_BYTES) throw new Error('Queue encryption is unavailable.')
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const data = Buffer.from(value, encrypt ? 'utf8' : 'base64url')
  const iv = encrypt ? crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES)) : data.subarray(0, AES_GCM_IV_BYTES)
  const additionalData = new TextEncoder().encode(`screeb/batch/v1/${batch.id}/${batch.since}`)
  const algorithm = { name: 'AES-GCM', iv, additionalData }

  if (!encrypt) return Buffer.from(await crypto.subtle.decrypt(algorithm, aes, data.subarray(AES_GCM_IV_BYTES))).toString('utf8')
  return Buffer.concat([iv, Buffer.from(await crypto.subtle.encrypt(algorithm, aes, data))]).toString('base64url')
}

// Only a newer, fully verified token from the original authorization can
// replace the running credential. Never renew a paused or superseded run.
export const renewAccess = async (ctx: QueueContext, b: Batch) => {
  const { runner, since, token, canWrite } = ctx

  if (!token || !canWrite || b.status !== 'running' || !b.run) return
  const old = await runner.storage.get<string | StoredAccess>(accessKey)

  if (!old || typeof old === 'string' || (await cipher(runner.secret, b, old.encrypted, false)) === token) return
  let replacement: StoredAccess | undefined
  const encrypted = await cipher(runner.secret, b, token, true)

  await runner.resolve(token, since, (grantId, expiresAt) => {
    if (grantId === old.grantId && expiresAt > old.expiresAt) replacement = { grantId, expiresAt, encrypted }
  })
  if (!replacement || !(await runner.authorized(since))) return
  await runner.storage.transaction(async (tx) => {
    const active = await tx.get<Batch>(key)
    const current = await tx.get<StoredAccess>(accessKey)

    if (
      active?.status === 'running' &&
      active.id === b.id &&
      active.run?.id === b.run?.id &&
      active.since === since &&
      active.expires > Date.now() &&
      current?.encrypted === old.encrypted &&
      !(await tx.get(signalKey))
    )
      await tx.put(accessKey, replacement)
  })
}
