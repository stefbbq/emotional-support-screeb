// Bungie's write endpoints, each named once. The code that sends a write and the wrappers that watch writes
// share these names instead of matching on pieces of a path.
export const actions = {
  transfer: '/Destiny2/Actions/Items/TransferItem/',
  equip: '/Destiny2/Actions/Items/EquipItems/',
  insertPlug: '/Destiny2/Actions/Items/InsertSocketPlugFree/',
  snapshotLoadout: '/Destiny2/Actions/Loadouts/SnapshotLoadout/',
  styleLoadout: '/Destiny2/Actions/Loadouts/UpdateLoadoutIdentifiers/',
  equipLoadout: '/Destiny2/Actions/Loadouts/EquipLoadout/',
} as const;

// The part of a profile a write makes stale.
export function changedBy(path: string) {
  return path === actions.transfer ? 'inventory' : path === actions.equip || path === actions.equipLoadout ? 'equipment' :
    path === actions.insertPlug ? 'sockets' : 'loadouts';
}
