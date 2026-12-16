import { BungieClient, type Definition } from './bungie.ts';

export interface Component<T> { data?: T }
export interface Item { quantity?: number; itemHash: number; itemInstanceId?: string; bucketHash: number; state?: number; transferStatus?: number }
export interface Character { characterId: string; classType: number; light: number; dateLastPlayed: string }
export interface Loadout { nameHash: number; colorHash: number; iconHash: number; items: { itemInstanceId: string; plugItemHashes?: number[] }[] }
export interface Socket { plugHash?: number | null; isVisible?: boolean; isEnabled?: boolean }
export interface Plug { plugItemHash: number; canInsert?: boolean; insertFailIndexes?: number[] }
interface ItemInstance {
  damageType?: number;
  primaryStat?: { statHash?: number; value: number };
  energy?: { energyCapacity: number; energyUsed: number; energyUnused: number };
  gearTier?: number | null;
}
interface ItemStats { stats: Record<string, { statHash: number; value: number }> }
type Inventory = { items: Item[] };
type PlugSets = { plugs: Record<string, Plug[]> };
type Sockets = { sockets: Socket[] };

export interface GearComponents {
  reusablePlugs?: Component<Record<string, PlugSets>>;
  instances?: Component<Record<string, ItemInstance>>;
  stats?: Component<Record<string, ItemStats>>;
  sockets?: Component<Record<string, Sockets>>;
}
export interface GearProfile {
  responseMintedTimestamp?: string;
  characters?: Component<Record<string, Character>>;
  profileInventory?: Component<Inventory>;
  profileCurrencies?: Component<Inventory>;
  characterInventories?: Component<Record<string, Inventory>>;
  characterEquipment?: Component<Record<string, Inventory>>;
  characterLoadouts?: Component<Record<string, { loadouts: Loadout[] }>>;
  characterPlugSets?: Component<Record<string, PlugSets>>;
  profilePlugSets?: Component<PlugSets>;
  itemComponents?: GearComponents;
}

export interface ItemDetails {
  characterId?: string | null;
  item?: Component<Item>;
  instance?: Component<ItemInstance>;
  stats?: Component<ItemStats>;
  sockets?: Component<Sockets>;
  reusablePlugs?: Component<PlugSets>;
}

export const inventoryComponents = [102, 200, 201, 205];
export const itemDefinition = 'DestinyInventoryItemDefinition';
export const postmasterBucket = 215593132;
export const gearSlots = {
  1498876634: 'kinetic', 2465295065: 'energy', 953998645: 'power',
  3448274439: 'helmet', 3551918588: 'gauntlets', 14239492: 'chest',
  20886954: 'legs', 1585787867: 'class item', 3284755031: 'subclass',
} as Record<number, string>;
export const classes = ['Titan', 'Hunter', 'Warlock'];
const damageTypes = ['None', 'Kinetic', 'Arc', 'Solar', 'Void', 'Raid', 'Stasis', 'Strand'];
const ammoTypes = ['None', 'Primary', 'Special', 'Heavy'];

export function usableId(value?: string): value is string {
  return !!value && value !== '0';
}

export function requireCharacter(profile: GearProfile, id: string) {
  const character = profile.characters?.data?.[id];
  if (!character) throw new Error('That character is not on the selected Destiny membership.');
  return character;
}

export function requireLoadout(profile: GearProfile, id: string, slot: number) {
  requireCharacter(profile, id);
  const loadout = profile.characterLoadouts?.data?.[id]?.loadouts[slot - 1];
  if (!loadout || !Array.isArray(loadout.items)) throw new Error('That loadout slot is unavailable.');
  return loadout;
}

export function occupied(loadout: Loadout) {
  return loadout.items.some((item) => usableId(item.itemInstanceId));
}

export interface OwnedItem extends Item {
  itemInstanceId: string;
  location: 'equipped' | 'inventory' | 'vault' | 'postmaster';
  characterId?: string;
}

export function listOwned(profile: GearProfile) {
  if (!profile.profileInventory?.data || !profile.characterInventories?.data || !profile.characterEquipment?.data) {
    throw new Error('Bungie did not return all inventory locations. Try checking inventory again.');
  }
  const items = new Map<string, OwnedItem>();
  const add = (entries: Item[], location: OwnedItem['location'], characterId?: string) => {
    for (const item of entries) {
      if (!usableId(item.itemInstanceId) || items.has(item.itemInstanceId)) continue;
      items.set(item.itemInstanceId, { ...item, itemInstanceId: item.itemInstanceId, characterId,
        location: item.bucketHash === postmasterBucket ? 'postmaster' : location });
    }
  };
  for (const [characterId, itemsOnCharacter] of Object.entries(profile.characterEquipment.data)) {
    add(itemsOnCharacter.items, 'equipped', characterId);
  }
  for (const [characterId, itemsOnCharacter] of Object.entries(profile.characterInventories.data)) {
    add(itemsOnCharacter.items, 'inventory', characterId);
  }
  add(profile.profileInventory.data.items, 'vault');
  return items;
}

export function gearSummary(item: Item, definition?: Definition, instance?: ItemInstance, stats?: ItemStats) {
  return {
    itemId: item.itemInstanceId, itemHash: item.itemHash, name: definition?.displayProperties?.name,
    type: definition?.itemTypeDisplayName, slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash],
    class: definition?.classType !== undefined ? classes[definition.classType] : undefined,
    rarity: definition?.inventory?.tierTypeName, tier: instance?.gearTier ?? undefined,
    power: instance?.primaryStat?.value, damage: damageTypes[instance?.damageType || definition?.defaultDamageType || -1],
    ammo: definition?.equippingBlock?.ammoType ? ammoTypes[definition.equippingBlock.ammoType] : undefined,
    energy: instance?.energy, locked: ((item.state ?? 0) & 1) !== 0,
    stats: stats ? Object.fromEntries(Object.entries(stats.stats).map(([hash, stat]) => [hash, stat.value])) : undefined,
  };
}

export async function namedStats(client: BungieClient, stats?: ItemStats) {
  if (!stats) return [];
  return Promise.all(Object.values(stats.stats).slice(0, 18).map(async ({ statHash, value }) => ({
    hash: statHash,
    name: (await client.definition('DestinyStatDefinition', statHash))?.displayProperties?.name,
    value,
  })));
}
