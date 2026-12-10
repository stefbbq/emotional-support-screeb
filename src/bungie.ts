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
  name?: string;
  displayProperties?: { name?: string; description?: string };
  itemTypeDisplayName?: string;
  itemType?: number;
  classType?: number;
  inventory?: { bucketTypeHash?: number; tierType?: number; tierTypeName?: string };
  equippingBlock?: { uniqueLabelHash?: number; uniqueLabel?: string; ammoType?: number };
  plug?: { plugCategoryIdentifier?: string; energyCost?: { energyCost?: number } };
  sockets?: {
    socketEntries?: SocketEntry[];
    socketCategories?: Array<{ socketCategoryHash: number; socketIndexes: number[] }>;
  };
  reusablePlugItems?: Array<{ plugItemHash: number }>;
  setData?: { questLineName?: string };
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

export class BungieClient {
  private readonly definitions = new Map<string, Promise<Definition | undefined>>();

  constructor(private readonly apiKey: string, private readonly accessToken: string) {}

  async request<T>(path: string, body?: object, authenticated = true): Promise<T> {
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
    if (response.status === 401) throw new Error('Bungie declined account access. Reconnect this MCP.');
    const data = await response.json<{ Response: T; ErrorCode: number; ErrorStatus: string }>();
    if (!response.ok || data.ErrorCode !== 1) {
      throw new Error(`Bungie returned ${data.ErrorStatus || response.status} (${data.ErrorCode ?? response.status}).`);
    }
    return data.Response;
  }

  account(): Promise<BungieAccount> {
    return this.request('/User/GetMembershipsForCurrentUser/');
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
    let lookup = this.definitions.get(key);
    if (!lookup) {
      lookup = this.request<Definition>(`/Destiny2/Manifest/${key}/`, undefined, false)
        .catch(() => undefined);
      this.definitions.set(key, lookup);
    }
    return lookup;
  }

  async loadoutPresets(): Promise<LoadoutPresets> {
    const manifest = await this.request<{
      jsonWorldComponentContentPaths: { en: Record<string, string> };
    }>('/Destiny2/Manifest/', undefined, false);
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
  if (!selected) throw new Error('Choose a membership ID from get_account.');
  const membership = memberships.find((candidate) => candidate.membershipId === selected);
  if (!membership) throw new Error('That membership does not belong to the connected Bungie account.');
  return membership;
}
