// The numbers Bungie's API uses for item kinds, classes, state flags and error codes.

export const ItemType = { Armor: 2, Weapon: 3, QuestStep: 12, Quest: 15, Subclass: 16, Bounty: 26 } as const

// Unknown marks gear that any class can use. Lower values name one class.
export const ClassType = { Titan: 0, Hunter: 1, Warlock: 2, Unknown: 3 } as const

// Bit flags in an item's transferStatus.
export const TransferStatus = { Equipped: 1, NotTransferrable: 2, NoRoom: 4 } as const
export const TRANSFER_BLOCKED = TransferStatus.Equipped | TransferStatus.NotTransferrable

// DestinyRecordState bit flags. Completed records can still need a manual claim.
export const RecordState = {
  Redeemed: 1,
  RewardUnavailable: 2,
  Incomplete: 4,
  Obscured: 8,
  Invisible: 16,
  Unowned: 32,
  CanEquipTitle: 64,
} as const

// DestinyCollectibleState bit flags.
export const CollectibleState = { NotAcquired: 1, Obscured: 2, Invisible: 4 } as const

// PlatformErrorCodes this server reacts to.
export const ErrorCode = {
  ItemNotFound: 1623,
  CannotEquip: 1640,
  UniqueEquipLimit: 1641,
  NoRoomInDestination: 1642,
  MustEquipInGame: 1655,
  GameServerThrottle: 1672,
  SocketActionRefused: 1676,
} as const

// A socket with nothing in it reports this plug hash.
export const EMPTY_PLUG_HASH = 4294967295

export const MAX_GUARDIAN_RANK = 11
