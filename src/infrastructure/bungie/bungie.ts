import { HTTP_SERVER_ERROR, HTTP_TOO_MANY_REQUESTS, HTTP_UNAUTHORIZED } from '../../shared/http.ts'
import {
  type BungieAccount,
  type BungieClient,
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

type ClientParts = Pick<BungieClient, 'request' | 'loadoutPresets'> & Partial<BungieClient>
type Lookups = Map<string, Promise<Definition | undefined>>

const profilePath = (membership: Membership, components: number[]) => {
  return `/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/?components=${components.join(',')}`
}

const itemPath = (membership: Membership, itemId: string, components: number[]) => {
  return `/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/Item/${itemId}/?components=${components.join(',')}`
}

const readDefinition = async (client: BungieClient, cache: DefinitionCache, lookups: Lookups, type: string, hash: number) => {
  const path = `${type}/${hash}`
  const version = await client.catalogVersion()
  const key = `${version ?? 'local'}/${path}`
  const cached = cache.get(key)

  if (cached && cached.expiresAt > Date.now()) {
    // Evict the least recently used definition, not the oldest.
    cache.delete(key)
    cache.set(key, cached)
    return cached.value
  }

  let lookup = lookups.get(key)

  if (!lookup) {
    lookup = client
      .request<Definition>(`/Destiny2/Manifest/${path}/`, undefined, false)
      .then((value) => {
        if (value && version !== 'unknown') {
          cache.delete(key)
          cache.set(key, { value, expiresAt: Date.now() + DEFINITION_TTL_MS })
          if (cache.size > DEFINITION_CACHE_LIMIT) cache.delete(cache.keys().next().value!)
        }

        return value
      })
      .catch((error) => {
        lookups.delete(key)
        if (error instanceof BungieThrottle) throw error
        return undefined
      })
      .then((value) => {
        if (!value) lookups.delete(key)
        return value
      })
    lookups.set(key, lookup)
  }

  return lookup
}

// Builds a client around the calls a transport supplies. The rest is derived from `request` and looks it up on the
// client at call time, so replacing one call also changes the calls that depend on it.
export const bungieClient = (parts: ClientParts, definitionCache: DefinitionCache = new Map(), accounts?: AccountCache): BungieClient => {
  const lookups: Lookups = new Map()
  let accountRequest: Promise<BungieAccount> | undefined

  const client: BungieClient = {
    // Synthetic clients only use their own definitions.
    catalogVersion: () => Promise.resolve(undefined),
    account: () => {
      const known = accounts?.get()

      if (known) return Promise.resolve(known)
      return (accountRequest ??= client.request<BungieAccount>('/User/GetMembershipsForCurrentUser/').then((account) => {
        accounts?.set(account)
        return account
      }))
    },
    membership: async (id) => selectMembership(await client.account(), id),
    profile: (membership, components) => client.request(profilePath(membership, components)),
    item: (membership, itemId, components) => client.request(itemPath(membership, itemId, components)),
    definition: (type, hash) => readDefinition(client, definitionCache, lookups, type, hash),
    ...parts,
  }

  return client
}

type GameManifest = {
  version: string
  jsonWorldComponentContentPaths: { en: Record<string, string> }
}
type PublicData = { manifest?: GameManifest; expires?: number; presets?: LoadoutPresets }
const publicData = new WeakMap<DefinitionCache, PublicData>()

// Lets `limit` calls run at once and queues the rest. A slot stays reserved until its response body has been consumed.
const connectionGate = (limit: number) => {
  const waiters: Array<() => void> = []
  let active = 0

  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active < limit) active++
    else await new Promise<void>((resolve) => waiters.push(resolve))

    try {
      return await run()
    } finally {
      const next = waiters.shift()

      if (next) next()
      else active--
    }
  }
}

const fetchBungie = async <T>(
  apiKey: string,
  accessToken: string,
  path: string,
  body: object | undefined,
  authenticated: boolean,
): Promise<T> => {
  const response = await fetch(`${BUNGIE_ORIGIN}/Platform${path}`, {
    method: body ? 'POST' : 'GET',
    ...(authenticated && !body && { cache: 'no-store' as const }),
    redirect: 'error',
    headers: {
      'X-API-Key': apiKey,
      ...(authenticated && { Authorization: `Bearer ${accessToken}` }),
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

const fetchPresets = async (shared: PublicData, manifest: GameManifest): Promise<LoadoutPresets> => {
  if (shared.presets && shared.manifest === manifest) return shared.presets
  const path = manifest.jsonWorldComponentContentPaths.en.DestinyLoadoutConstantsDefinition

  if (!path?.startsWith('/common/destiny2_content/')) throw new Error('Loadout presets are unavailable.')
  const response = await fetch(`${BUNGIE_ORIGIN}${path}`, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })

  if (!response.ok) throw new Error('Could not read loadout presets from Bungie.')
  const rows = Object.values(await response.json<Record<string, LoadoutPresets>>())
  const presets = rows.find((row) => row.loadoutNameHashes?.length && row.loadoutColorHashes?.length && row.loadoutIconHashes?.length)

  if (!presets) throw new Error('Bungie returned no loadout presets.')
  if (shared.manifest === manifest) shared.presets = presets
  return presets
}

// The client that talks to Bungie. Clients that share a definition cache also share the manifest and the presets.
export const liveClient = (
  apiKey: string,
  accessToken: string,
  definitionCache: DefinitionCache = new Map(),
  accounts?: AccountCache,
): BungieClient => {
  const shared = publicData.get(definitionCache) ?? {}
  const gate = connectionGate(MAX_CONNECTIONS)
  let manifestRequest: Promise<GameManifest> | undefined
  let presetRequest: Promise<LoadoutPresets> | undefined

  publicData.set(definitionCache, shared)

  const request = <T>(path: string, body?: object, authenticated = true) => {
    return gate(() => fetchBungie<T>(apiKey, accessToken, path, body, authenticated))
  }

  const manifest = () => {
    if (shared.manifest && (shared.expires ?? 0) > Date.now()) return Promise.resolve(shared.manifest)
    return (manifestRequest ??= request<GameManifest>('/Destiny2/Manifest/', undefined, false).then((latest) => {
      if (latest?.version) {
        if (latest.version !== shared.manifest?.version) delete shared.presets
        shared.manifest = latest
        shared.expires = Date.now() + MINUTE_MS
      }

      return latest
    }))
  }

  return bungieClient(
    {
      request,
      loadoutPresets: () => (presetRequest ??= manifest().then((current) => fetchPresets(shared, current))),
      catalogVersion: async () => (await manifest().catch(() => undefined))?.version ?? 'unknown',
    },
    definitionCache,
    accounts,
  )
}
