const BUNGIE_ORIGIN = 'https://www.bungie.net';

export interface BungieSecrets {
  BUNGIE_API_KEY: string;
  BUNGIE_CLIENT_ID: string;
  BUNGIE_CLIENT_SECRET: string;
}

export interface BungieGrant {
  membershipId: string;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
}

export class BungieGrantExpired extends Error {}

export async function exchangeBungieToken(
  env: BungieSecrets,
  fields: Record<string, string>,
): Promise<BungieGrant> {
  const response = await fetch(`${BUNGIE_ORIGIN}/Platform/App/OAuth/token/`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Basic ${btoa(`${env.BUNGIE_CLIENT_ID}:${env.BUNGIE_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-API-Key': env.BUNGIE_API_KEY,
    },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(12_000),
  });
  const data = await response.json<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    membership_id?: string;
    error?: string;
  }>();
  if (data.error === 'invalid_grant') throw new BungieGrantExpired();
  if (!response.ok || !data.access_token || !data.refresh_token ||
      !data.expires_in || !data.membership_id) {
    throw new Error('Bungie could not issue account access. Check the app configuration or try again.');
  }
  return {
    membershipId: data.membership_id,
    accessToken: data.access_token,
    accessExpiresAt: Date.now() + data.expires_in * 1000,
    refreshToken: data.refresh_token,
  };
}

export interface Membership {
  membershipType: number;
  membershipId: string;
  displayName: string;
}

export interface BungieAccount {
  primaryMembershipId?: string;
  destinyMemberships: Membership[];
  bungieNetUser: { displayName?: string };
}

export interface Definition {
  itemCount?: number;
  nonTransferrable?: boolean;
  materials?: { itemHash: number; count: number; countIsConstant: boolean; deleteOnAction: boolean; hasVirtualStackSize?: boolean }[];
  perks?: Array<{ perkHash: number }>;
  defaultDamageType?: number;
  intrinsicHash?: number;
  name?: string;
  displayProperties?: { name?: string; description?: string };
  itemTypeDisplayName?: string;
  itemType?: number;
  classType?: number;
  inventory?: { bucketTypeHash?: number; tierType?: number; tierTypeName?: string };
  equippingBlock?: { uniqueLabelHash?: number; uniqueLabel?: string; ammoType?: number };
  plug?: { plugCategoryIdentifier?: string; energyCost?: { energyCost?: number };
    insertionRules?: Array<{ failureMessage?: string }> };
  rankNumber?: number;
  presentationNodeHash?: number;
  children?: {
    presentationNodes?: Array<{ presentationNodeHash: number }>;
    records?: Array<{ recordHash: number }>;
  };
  sockets?: {
    socketEntries?: SocketEntry[];
    socketCategories?: Array<{ socketCategoryHash: number; socketIndexes: number[] }>;
  };
  reusablePlugItems?: Array<{ plugItemHash: number }>;
  setData?: { questLineName?: string; itemList?: Array<{ itemHash: number }> };
  value?: { itemValue?: Array<{ itemHash: number; quantity: number }> };
  progressDescription?: string;
  activityLightLevel?: number;
}

export interface SocketEntry {
  singleInitialItemHash?: number;
  reusablePlugSetHash?: number;
  randomizedPlugSetHash?: number;
  reusablePlugItems?: Array<{ plugItemHash: number }>;
}

export interface LoadoutPresets {
  loadoutNameHashes: number[];
  loadoutColorHashes: number[];
  loadoutIconHashes: number[];
}

export type DefinitionCache = Map<string, { value: Definition; expiresAt: number }>;

export class BungieRejection extends Error {}
export class BungieThrottle extends Error {
  constructor(message: string, readonly retryAfterMs: number) { super(message); }
}

export abstract class BungieClient {
  private readonly definitions = new Map<string, Promise<Definition | undefined>>();
  private accountRequest?: Promise<BungieAccount>;

  constructor(private readonly definitionCache: DefinitionCache = new Map()) {}
  abstract request<T>(path: string, body?: object, authenticated?: boolean): Promise<T>;
  abstract loadoutPresets(): Promise<LoadoutPresets>;
  // Synthetic clients only use their own definitions.
  catalogVersion(): Promise<string | undefined> { return Promise.resolve(undefined); }

  account(): Promise<BungieAccount> {
    return this.accountRequest ??= this.request('/User/GetMembershipsForCurrentUser/');
  }

  async membership(id?: string): Promise<Membership> {
    const account = await this.account();
    return selectMembership(account, id);
  }

  profile<T>(membership: Membership, components: number[]): Promise<T> {
    return this.request(`/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/?components=${components.join(',')}`);
  }

  item<T>(membership: Membership, itemId: string, components: number[]): Promise<T> {
    return this.request(`/Destiny2/${membership.membershipType}/Profile/${membership.membershipId}/Item/${itemId}/?components=${components.join(',')}`);
  }

  definition(type: string, hash: number): Promise<Definition | undefined> {
    const key = `${type}/${hash}`;
    const cached = this.definitionCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    let lookup = this.definitions.get(key);
    if (!lookup) {
      lookup = this.request<Definition>(`/Destiny2/Manifest/${key}/`, undefined, false)
        .then((value) => {
          if (value) {
            this.definitionCache.delete(key);
            this.definitionCache.set(key, { value, expiresAt: Date.now() + 15 * 60_000 });
            if (this.definitionCache.size > 512) this.definitionCache.delete(this.definitionCache.keys().next().value!);
          }
          return value;
        })
        .catch(() => undefined)
        .then(value => {
          if (!value) this.definitions.delete(key);
          return value;
        });
      this.definitions.set(key, lookup);
    }
    return lookup;
  }
}

interface GameManifest { version: string; jsonWorldComponentContentPaths: { en: Record<string, string> } }
export class LiveBungieClient extends BungieClient {
  private manifestRequest?: Promise<GameManifest>;
  private presetRequest?: Promise<LoadoutPresets>;
  private manifest() {
    return this.manifestRequest ??= this.request<GameManifest>('/Destiny2/Manifest/', undefined, false);
  }

  override async catalogVersion() {
    return (await this.manifest().catch(() => undefined))?.version ?? 'unknown';
  }
  private readonly connectionWaiters: Array<() => void> = [];
  private activeConnections = 0;

  constructor(private readonly apiKey: string, private readonly accessToken: string,
    definitionCache?: DefinitionCache) { super(definitionCache); }

  async request<T>(path: string, body?: object, authenticated = true): Promise<T> {
    // Reserve connection slots until the response bodies have been consumed.
    if (this.activeConnections < 6) this.activeConnections++;
    else await new Promise<void>((resolve) => this.connectionWaiters.push(resolve));
    try {
      return await this.fetchBungie<T>(path, body, authenticated);
    } finally {
      const next = this.connectionWaiters.shift();
      if (next) next();
      else this.activeConnections--;
    }
  }

  private async fetchBungie<T>(path: string, body: object | undefined, authenticated: boolean): Promise<T> {
    const response = await fetch(`${BUNGIE_ORIGIN}/Platform${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        'X-API-Key': this.apiKey,
        ...(authenticated && { Authorization: `Bearer ${this.accessToken}` }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    const data = await response.json<{ Response: T; ErrorCode: number; ErrorStatus: string; ThrottleSeconds?: number }>()
      .catch(() => undefined);
    if (response.status === 401) throw new Error('Bungie declined account access. Reconnect this MCP.');
    if (!response.ok || data?.ErrorCode !== 1) {
      const message = `Bungie returned ${data?.ErrorStatus || response.status} (${data?.ErrorCode ?? response.status}).`;
      if (response.status === 429 || data?.ErrorStatus === 'PerEndpointRequestThrottleExceeded') {
        const seconds = Number(response.headers.get('Retry-After')) || data?.ThrottleSeconds || 1;
        throw new BungieThrottle(message, Math.max(550, seconds * 1000));
      }
      if (data?.ErrorCode && data.ErrorCode !== 1 && response.status < 500) throw new BungieRejection(message);
      throw new Error(message);
    }
    return data.Response;
  }

  loadoutPresets() {
    return this.presetRequest ??= this.fetchPresets();
  }

  private async fetchPresets(): Promise<LoadoutPresets> {
    const manifest = await this.manifest();
    const path = manifest.jsonWorldComponentContentPaths.en.DestinyLoadoutConstantsDefinition;
    if (!path?.startsWith('/common/destiny2_content/')) throw new Error('Loadout presets are unavailable.');
    const response = await fetch(`${BUNGIE_ORIGIN}${path}`, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error('Could not read loadout presets from Bungie.');
    const rows = Object.values(await response.json<Record<string, LoadoutPresets>>());
    const presets = rows.find((row) => row.loadoutNameHashes?.length &&
      row.loadoutColorHashes?.length && row.loadoutIconHashes?.length);
    if (!presets) throw new Error('Bungie returned no loadout presets.');
    return presets;
  }
}

export function selectMembership(account: BungieAccount, id?: string): Membership {
  const memberships = account.destinyMemberships;
  if (!memberships.length) throw new Error('This Bungie account has no Destiny membership.');
  const selected = id ?? account.primaryMembershipId ??
    (memberships.length === 1 ? memberships[0].membershipId : undefined);
  if (!selected) throw new Error('Multiple Destiny memberships are available. A membership ID is required.');
  const membership = memberships.find((candidate) => candidate.membershipId === selected);
  if (!membership) throw new Error('That membership does not belong to the connected Bungie account.');
  return membership;
}
