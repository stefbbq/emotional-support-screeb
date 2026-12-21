import { HTTP_SERVER_ERROR, HTTP_TOO_MANY_REQUESTS, HTTP_UNAUTHORIZED } from '../../shared/http.ts'
import {
  type BungieAccount,
  BungieRejection,
  BungieThrottle,
  type Definition,
  type DefinitionCache,
  type LoadoutPresets,
  type Membership,
} from '../../domain/game.ts'
import { MINUTE_MS, SECOND_MS } from '../../shared/time.ts'

const REQUEST_TIMEOUT_MS = 12_000
const DEFINITION_TTL_MS = 900_000
const MIN_THROTTLE_WAIT_MS = 550

const BUNGIE_SUCCESS_CODE = 1
const DEFINITION_CACHE_LIMIT = 512
const MAX_CONNECTIONS = 6
const BUNGIE_ORIGIN = 'https://www.bungie.net'

// Memberships rarely change. A caller may keep them across requests for one grant.
export type AccountCache = {
  get(): BungieAccount | undefined
  set(value: BungieAccount): void
}
export * from '../../domain/game.ts'

export type BungieSecrets = {
  BUNGIE_API_KEY: string
  BUNGIE_CLIENT_ID: string
  BUNGIE_CLIENT_SECRET: string
}

export type BungieGrant = {
  membershipId: string
  accessToken: string
  accessExpiresAt: number
  refreshToken: string
}

export class BungieGrantExpired extends Error {}

export const exchangeBungieToken = async (env: BungieSecrets, fields: Record<string, string>): Promise<BungieGrant> => {
  const response = await fetch(`${BUNGIE_ORIGIN}/Platform/App/OAuth/token/`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Basic ${btoa(`${env.BUNGIE_CLIENT_ID}:${env.BUNGIE_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-API-Key': env.BUNGIE_API_KEY,
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  const data = await response.json<{
    access_token?: string
    refresh_token?: string
    expires_in?: number
    membership_id?: string
    error?: string
  }>()

  if (data.error === 'invalid_grant') throw new BungieGrantExpired()

  if (!response.ok || !data.access_token || !data.refresh_token || !data.expires_in || !data.membership_id) {
    throw new Error('Bungie could not issue account access. Check the app configuration or try again.')
  }

  return {
    membershipId: data.membership_id,
    accessToken: data.access_token,
    accessExpiresAt: Date.now() + data.expires_in * SECOND_MS,
    refreshToken: data.refresh_token,
  }
}

export const selectMembership = (account: BungieAccount, id?: string): Membership => {
  const memberships = account.destinyMemberships

  if (!memberships.length) throw new Error('This Bungie account has no Destiny membership.')
  const selected = id ?? account.primaryMembershipId ?? (memberships.length === 1 ? memberships[0].membershipId : undefined)

  if (!selected) throw new Error('Multiple Destiny memberships are available. A membership ID is required.')
  const membership = memberships.find((candidate) => candidate.membershipId === selected)

  if (!membership) throw new Error('That membership does not belong to the connected Bungie account.')
  return membership
}

export abstract class BungieClient {
  private readonly definitions = new Map<string, Promise<Definition | undefined>>()
  private accountRequest?: Promise<BungieAccount>

  constructor(
    private readonly definitionCache: DefinitionCache = new Map(),
    private readonly accounts?: AccountCache,
  ) {}
  abstract request<T>(path: string, body?: object, authenticated?: boolean): Promise<T>
  abstract loadoutPresets(): Promise<LoadoutPresets>
  // Synthetic clients only use their own definitions.
  catalogVersion(): Promise<string | undefined> {
    return Promise.resolve(undefined)
  }

  account(): Promise<BungieAccount> {
    const known = this.accounts?.get()

    if (known) return Promise.resolve(known)
    return (this.accountRequest ??= this.request<BungieAccount>('/User/GetMembershipsForCurrentUser/').then((account) => {
      this.accounts?.set(account)
      return account
    }))
  }

  async membership(id?: string): Promise<Membership> {
    const account = await this.account()

    return selectMembership(account, id)
  }

  profile<T>(membership: Membership, components: number[]): Promise<T> {
    return this.request(`/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/?components=${components.join(',')}`)
  }

  item<T>(membership: Membership, itemId: string, components: number[]): Promise<T> {
    return this.request(
      `/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/Item/${itemId}/?components=${components.join(',')}`,
    )
  }

  async definition(type: string, hash: number): Promise<Definition | undefined> {
    const path = `${type}/${hash}`
    const version = await this.catalogVersion()
    const key = `${version ?? 'local'}/${path}`
    const cached = this.definitionCache.get(key)

    if (cached && cached.expiresAt > Date.now()) {
      // Evict the least recently used definition, not the oldest.
      this.definitionCache.delete(key)
      this.definitionCache.set(key, cached)
      return cached.value
    }

    let lookup = this.definitions.get(key)

    if (!lookup) {
      lookup = this.request<Definition>(`/Destiny2/Manifest/${path}/`, undefined, false)
        .then((value) => {
          if (value && version !== 'unknown') {
            this.definitionCache.delete(key)
            this.definitionCache.set(key, { value, expiresAt: Date.now() + DEFINITION_TTL_MS })
            if (this.definitionCache.size > DEFINITION_CACHE_LIMIT) this.definitionCache.delete(this.definitionCache.keys().next().value!)
          }

          return value
        })
        .catch((error) => {
          this.definitions.delete(key)
          if (error instanceof BungieThrottle) throw error
          return undefined
        })
        .then((value) => {
          if (!value) this.definitions.delete(key)
          return value
        })
      this.definitions.set(key, lookup)
    }

    return lookup
  }
}

type GameManifest = {
  version: string
  jsonWorldComponentContentPaths: { en: Record<string, string> }
}
type PublicData = { manifest?: GameManifest; expires?: number; presets?: LoadoutPresets }
const publicData = new WeakMap<DefinitionCache, PublicData>()

export class LiveBungieClient extends BungieClient {
  private manifestRequest?: Promise<GameManifest>
  private presetRequest?: Promise<LoadoutPresets>
  private readonly shared: PublicData
  private manifest() {
    if (this.shared.manifest && (this.shared.expires ?? 0) > Date.now()) return Promise.resolve(this.shared.manifest)
    return (this.manifestRequest ??= this.request<GameManifest>('/Destiny2/Manifest/', undefined, false).then((manifest) => {
      if (manifest?.version) {
        if (manifest.version !== this.shared.manifest?.version) delete this.shared.presets
        this.shared.manifest = manifest
        this.shared.expires = Date.now() + MINUTE_MS
      }

      return manifest
    }))
  }

  override async catalogVersion() {
    return (await this.manifest().catch(() => undefined))?.version ?? 'unknown'
  }
  private readonly connectionWaiters: Array<() => void> = []
  private activeConnections = 0

  constructor(
    private readonly apiKey: string,
    private readonly accessToken: string,
    definitionCache: DefinitionCache = new Map(),
    accounts?: AccountCache,
  ) {
    super(definitionCache, accounts)
    this.shared = publicData.get(definitionCache) ?? {}
    publicData.set(definitionCache, this.shared)
  }

  async request<T>(path: string, body?: object, authenticated = true): Promise<T> {
    // Reserve connection slots until the response bodies have been consumed.
    if (this.activeConnections < MAX_CONNECTIONS) this.activeConnections++
    else await new Promise<void>((resolve) => this.connectionWaiters.push(resolve))

    try {
      return await this.fetchBungie<T>(path, body, authenticated)
    } finally {
      const next = this.connectionWaiters.shift()

      if (next) next()
      else this.activeConnections--
    }
  }

  private async fetchBungie<T>(path: string, body: object | undefined, authenticated: boolean): Promise<T> {
    const response = await fetch(`${BUNGIE_ORIGIN}/Platform${path}`, {
      method: body ? 'POST' : 'GET',
      ...(authenticated && !body && { cache: 'no-store' as const }),
      redirect: 'error',
      headers: {
        'X-API-Key': this.apiKey,
        ...(authenticated && { Authorization: `Bearer ${this.accessToken}` }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    const data = await response
      .json<{ Response: T; ErrorCode: number; ErrorStatus: string; ThrottleSeconds?: number }>()
      .catch(() => undefined)

    if (response.status === HTTP_UNAUTHORIZED) throw new Error('Bungie declined account access. Reconnect this MCP.')

    if (!response.ok || data?.ErrorCode !== 1) {
      const message = `Bungie returned ${data?.ErrorStatus || response.status} (${data?.ErrorCode ?? response.status}).`

      if (response.status === HTTP_TOO_MANY_REQUESTS || data?.ErrorStatus === 'PerEndpointRequestThrottleExceeded') {
        const seconds = Number(response.headers.get('Retry-After')) || data?.ThrottleSeconds || 1

        throw new BungieThrottle(message, Math.max(MIN_THROTTLE_WAIT_MS, seconds * SECOND_MS))
      }

      if (data?.ErrorCode && data.ErrorCode !== BUNGIE_SUCCESS_CODE && response.status < HTTP_SERVER_ERROR)
        throw new BungieRejection(message, data.ErrorCode)
      throw new Error(message)
    }

    return data.Response
  }

  loadoutPresets() {
    return (this.presetRequest ??= this.fetchPresets())
  }

  private async fetchPresets(): Promise<LoadoutPresets> {
    const manifest = await this.manifest()

    if (this.shared.presets && this.shared.manifest === manifest) return this.shared.presets
    const path = manifest.jsonWorldComponentContentPaths.en.DestinyLoadoutConstantsDefinition

    if (!path?.startsWith('/common/destiny2_content/')) throw new Error('Loadout presets are unavailable.')
    const response = await fetch(`${BUNGIE_ORIGIN}${path}`, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })

    if (!response.ok) throw new Error('Could not read loadout presets from Bungie.')
    const rows = Object.values(await response.json<Record<string, LoadoutPresets>>())
    const presets = rows.find((row) => row.loadoutNameHashes?.length && row.loadoutColorHashes?.length && row.loadoutIconHashes?.length)

    if (!presets) throw new Error('Bungie returned no loadout presets.')
    if (this.shared.manifest === manifest) this.shared.presets = presets
    return presets
  }
}
