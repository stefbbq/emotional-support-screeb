import { type BungieSecrets, LiveBungieClient, exchangeBungieToken } from '../../infrastructure/bungie/bungie.ts'
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '../../shared/time.ts'
import { AES_GCM_IV_BYTES } from '../../shared/runtime.ts'

const stateCookie = '__Host-screeb-signin'
const sessionCookie = '__Host-screeb-setup'
const statePrefix = 'site-'
const STATE_MINUTES = 10
const stateSeconds = (STATE_MINUTES * MINUTE_MS) / SECOND_MS
const sessionSeconds = HOUR_MS / SECOND_MS
const MAX_COOKIE_LENGTH = 4096
const MAX_DISPLAY_NAME = 96
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const bungieCallback = '/auth/bungie/callback'

export type OnboardingEnv = {
  MCP_RESOURCE: string
  ONBOARDING_SESSION_KEY: string
} & BungieSecrets

const encode = (bytes: Uint8Array) => {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

const decode = (value: string) => {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
}

const sessionKey = async (env: OnboardingEnv) => {
  return crypto.subtle.importKey('raw', decode(env.ONBOARDING_SESSION_KEY), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

const cookieContext = (env: OnboardingEnv, name: string) => {
  // Legacy setup cookies authenticated only a display name, never an account ID.
  const purpose = name === sessionCookie ? 'screeb-account-v2' : name

  return encoder.encode(`${purpose}:${new URL(env.MCP_RESOURCE).origin}`)
}

const seal = async (env: OnboardingEnv, purpose: string, value: string, maxAge: number) => {
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES))
  const payload = encoder.encode(JSON.stringify({ value, expiresAt: Date.now() + maxAge * SECOND_MS }))

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: cookieContext(env, purpose) },
    await sessionKey(env),
    payload,
  )

  return `${encode(iv)}.${encode(new Uint8Array(ciphertext))}`
}

const readCookie = async (request: Request, env: OnboardingEnv, name: string) => {
  const entry = request.headers
    .get('Cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))

  if (!entry || !env.ONBOARDING_SESSION_KEY) return undefined

  try {
    const [iv, ciphertext, extra] = entry.slice(name.length + 1).split('.')

    if (!iv || !ciphertext || extra !== undefined || ciphertext.length > MAX_COOKIE_LENGTH) return undefined

    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(iv), additionalData: cookieContext(env, name) },
      await sessionKey(env),
      decode(ciphertext),
    )

    const data: { value: string; expiresAt: number } = JSON.parse(decoder.decode(plaintext))

    return data.expiresAt > Date.now() && typeof data.value === 'string' ? data.value : undefined
  } catch {
    return undefined
  }
}

const cookie = (name: string, value: string, maxAge: number) => {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}

export type SiteAccount = {
  name: string
  primaryMembershipId?: string
  userId: string
  nonce: string
  signedInAt: number
}

export const readSiteAccount = async (request: Request, env: OnboardingEnv): Promise<SiteAccount | undefined> => {
  const raw = await readCookie(request, env, sessionCookie)

  if (!raw) return undefined

  try {
    const account = JSON.parse(raw) as SiteAccount

    if (
      typeof account.name === 'string' &&
      /^\d{1,20}$/.test(account.userId) &&
      typeof account.nonce === 'string' &&
      Number.isSafeInteger(account.signedInAt)
    )
      return account
  } catch {
    return undefined
  }
}

export const bungieAuthorizeUrl = (env: OnboardingEnv, state: string) => {
  const url = new URL('https://www.bungie.net/en/oauth/authorize')

  url.search = new URLSearchParams({
    client_id: env.BUNGIE_CLIENT_ID,
    response_type: 'code',
    state,
    redirect_uri: new URL(bungieCallback, env.MCP_RESOURCE).href,
  }).toString()
  return url.href
}

export const beginSiteSignIn = async (env: OnboardingEnv, dashboard = false) => {
  const state = statePrefix + (dashboard ? 'dashboard-' : '') + crypto.randomUUID()
  const sealed = await seal(env, stateCookie, state, stateSeconds)

  return { url: bungieAuthorizeUrl(env, state), headers: new Headers({ 'Set-Cookie': cookie(stateCookie, sealed, stateSeconds) }) }
}

export const isSiteSignIn = (url: URL) => {
  return url.searchParams.get('state')?.startsWith(statePrefix) ?? false
}

export const finishSiteSignIn = async (request: Request, url: URL, env: OnboardingEnv) => {
  const expected = await readCookie(request, env, stateCookie)

  if (!expected || expected !== url.searchParams.get('state')) return { status: 'expired' } as const
  const headers = new Headers({ 'Set-Cookie': cookie(stateCookie, '', 0) })
  const code = url.searchParams.get('code')

  if (!code || url.searchParams.has('error')) return { status: 'cancelled', headers } as const

  const grant = await exchangeBungieToken(env, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: new URL(bungieCallback, env.MCP_RESOURCE).href,
  })

  const account = await new LiveBungieClient(env.BUNGIE_API_KEY, grant.accessToken).account().catch(() => undefined)
  const name = account?.bungieNetUser.displayName?.trim().slice(0, MAX_DISPLAY_NAME) || 'Bungie account'
  const primaryMembershipId = account?.destinyMemberships?.find((m) => m.membershipId === account.primaryMembershipId)?.membershipId
  const session: SiteAccount = { name, primaryMembershipId, userId: grant.membershipId, nonce: crypto.randomUUID(), signedInAt: Date.now() }
  const sealed = await seal(env, sessionCookie, JSON.stringify(session), sessionSeconds)

  headers.append('Set-Cookie', cookie(sessionCookie, sealed, sessionSeconds))
  return { status: 'signed-in', dashboard: expected.startsWith(`${statePrefix}dashboard-`), headers } as const
}

export const clearSiteAccount = () => {
  const headers = new Headers()

  headers.append('Set-Cookie', cookie(sessionCookie, '', 0))
  headers.append('Set-Cookie', cookie(stateCookie, '', 0))
  return headers
}
