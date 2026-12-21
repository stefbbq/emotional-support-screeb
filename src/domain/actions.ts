// Bungie's write endpoints, each named once. The code that sends a write and the wrappers that watch writes
// share these names instead of matching on pieces of a path.
export const actions = {
  transfer: '/Destiny2/Actions/Items/TransferItem/',
  equip: '/Destiny2/Actions/Items/EquipItems/',
  insertPlug: '/Destiny2/Actions/Items/InsertSocketPlugFree/',
  snapshotLoadout: '/Destiny2/Actions/Loadouts/SnapshotLoadout/',
  styleLoadout: '/Destiny2/Actions/Loadouts/UpdateLoadoutIdentifiers/',
  equipLoadout: '/Destiny2/Actions/Loadouts/EquipLoadout/',
} as const

type Target = {
  characterId: string
  membershipType: number
}
export type LoadoutStyle = {
  nameHash: number
  colorHash: number
  iconHash: number
}

// One write and the body Bungie expects for it. Code that sends a write builds one of these, so a wrong or
// missing field is a type error, and code that watches writes can tell them apart without guessing at the body.
export type Write =
  | {
      path: typeof actions.transfer
      body: Target & { itemReferenceHash: number; itemId: string; stackSize: number; transferToVault: boolean }
    }
  | { path: typeof actions.equip; body: Target & { itemIds: string[] } }
  | {
      path: typeof actions.insertPlug
      body: Target & { itemId: string; plug: { socketArrayType: number; socketIndex: number; plugItemHash: number } }
    }
  | { path: typeof actions.snapshotLoadout | typeof actions.styleLoadout; body: Target & LoadoutStyle & { loadoutIndex: number } }
  | { path: typeof actions.equipLoadout; body: Target & { loadoutIndex: number } }

const paths = new Set<string>(Object.values(actions))

// Recognizes a write as it passes through a client wrapper. Anything else is not one of ours.
export const asWrite = (path: string, body: object): Write | undefined => {
  return paths.has(path) ? ({ path, body } as Write) : undefined
}

// The part of a profile a write makes stale.
export const changedBy = (path: string) => {
  return path === actions.transfer
    ? 'inventory'
    : path === actions.equip || path === actions.equipLoadout
      ? 'equipment'
      : path === actions.insertPlug
        ? 'sockets'
        : 'loadouts'
}
