export type Membership = {
  membershipType: number
  membershipId: string
  displayName: string
}

export type BungieAccount = {
  primaryMembershipId?: string
  destinyMemberships: Membership[]
  bungieNetUser: { displayName?: string }
}

export type Definition = {
  itemCount?: number
  nonTransferrable?: boolean
  materials?: { itemHash: number; count: number; countIsConstant: boolean; deleteOnAction: boolean; hasVirtualStackSize?: boolean }[]
  perks?: Array<{ perkHash: number }>
  defaultDamageType?: number
  intrinsicHash?: number
  name?: string
  displayProperties?: { name?: string; description?: string }
  itemTypeDisplayName?: string
  itemType?: number
  classType?: number
  inventory?: { bucketTypeHash?: number; tierType?: number; tierTypeName?: string }
  equippingBlock?: { uniqueLabelHash?: number; uniqueLabel?: string; ammoType?: number }
  plug?: { plugCategoryIdentifier?: string; energyCost?: { energyCost?: number }; insertionRules?: Array<{ failureMessage?: string }> }
  rankNumber?: number
  presentationNodeHash?: number
  children?: {
    presentationNodes?: Array<{ presentationNodeHash: number }>
    records?: Array<{ recordHash: number }>
  }
  sockets?: {
    socketEntries?: SocketEntry[]
    socketCategories?: Array<{ socketCategoryHash: number; socketIndexes: number[] }>
  }
  reusablePlugItems?: Array<{ plugItemHash: number }>
  setData?: { questLineName?: string; itemList?: Array<{ itemHash: number }> }
  value?: { itemValue?: Array<{ itemHash: number; quantity: number }> }
  progressDescription?: string
  activityLightLevel?: number
}

export type SocketEntry = {
  singleInitialItemHash?: number
  reusablePlugSetHash?: number
  randomizedPlugSetHash?: number
  reusablePlugItems?: Array<{ plugItemHash: number }>
}

export type LoadoutPresets = {
  loadoutNameHashes: number[]
  loadoutColorHashes: number[]
  loadoutIconHashes: number[]
}

export type DefinitionCache = Map<string, { value: Definition; expiresAt: number }>

export class BungieRejection extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message)
  }
}
export class BungieThrottle extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message)
  }
}

export type BungieClient = {
  request<T>(path: string, body?: object, authenticated?: boolean): Promise<T>
  catalogVersion(): Promise<string | undefined>
  loadoutPresets(): Promise<LoadoutPresets>
  account(): Promise<BungieAccount>
  membership(id?: string): Promise<Membership>
  profile<T>(membership: Membership, components: number[], intent?: 'approval' | 'observe'): Promise<T>
  item<T>(membership: Membership, id: string, components: number[]): Promise<T>
  transferDefinition?(hash: number): Promise<Definition | undefined>
  definition(type: string, hash: number): Promise<Definition | undefined>
}

export const composeClient = (base: BungieClient, overrides: Partial<BungieClient>): BungieClient => {
  return {
    request: (path, body, auth) => base.request(path, body, auth),
    catalogVersion: () => base.catalogVersion(),
    loadoutPresets: () => base.loadoutPresets(),
    account: () => base.account(),
    membership: (id) => base.membership(id),
    definition: (type, hash) => base.definition(type, hash),
    profile: (m, c, intent) => base.profile(m, c, intent),
    item: (m, id, c) => base.item(m, id, c),
    ...(base.transferDefinition && { transferDefinition: (hash: number) => base.transferDefinition!(hash) }),
    ...overrides,
  }
}

export class ProfileReadError extends Error {
  constructor(
    readonly components: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'Profile request failed.')
  }
}

export class PendingProfile extends Error {
  constructor(
    message: string,
    readonly details: {
      observed?: string
      latest?: string
      lastWrite?: number
      ageMs?: number
    },
  ) {
    super(message)
  }
}
