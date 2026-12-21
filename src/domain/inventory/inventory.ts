import { TRANSFER_BLOCKED } from '../enums.ts'
import { Component as BungieComponent } from '../components.ts'
import hashes from './hashes.json' with { type: 'json' }
import { type Definition } from '../game.ts'

export type Component<T> = {
  data?: T
}
export type Item = {
  quantity?: number
  itemHash: number
  itemInstanceId?: string
  bucketHash: number
  state?: number
  transferStatus?: number
}
export type Character = {
  characterId: string
  classType: number
  light: number
  dateLastPlayed: string
}
export type Loadout = {
  nameHash: number
  colorHash: number
  iconHash: number
  items: { itemInstanceId: string; plugItemHashes?: number[] }[]
}
export type Socket = {
  plugHash?: number | null
  isVisible?: boolean
  isEnabled?: boolean
}
export type Plug = {
  plugItemHash: number
  canInsert?: boolean
  insertFailIndexes?: number[]
}
type ItemInstance = {
  damageType?: number
  primaryStat?: { statHash?: number; value: number }
  energy?: { energyCapacity: number; energyUsed: number; energyUnused: number }
  gearTier?: number | null
}
export type ItemStats = {
  stats: Record<string, { statHash: number; value: number }>
}
type Inventory = { items: Item[] }
type PlugSets = { plugs: Record<string, Plug[]> }
type Sockets = { sockets: Socket[] }

export type GearComponents = {
  reusablePlugs?: Component<Record<string, PlugSets>>
  instances?: Component<Record<string, ItemInstance>>
  stats?: Component<Record<string, ItemStats>>
  sockets?: Component<Record<string, Sockets>>
}
export type GearProfile = {
  responseMintedTimestamp?: string
  characters?: Component<Record<string, Character>>
  profileInventory?: Component<Inventory>
  profileCurrencies?: Component<Inventory>
  characterInventories?: Component<Record<string, Inventory>>
  characterEquipment?: Component<Record<string, Inventory>>
  characterLoadouts?: Component<Record<string, { loadouts: Loadout[] }>>
  characterPlugSets?: Component<Record<string, PlugSets>>
  profilePlugSets?: Component<PlugSets>
  itemComponents?: GearComponents
}

export type ItemDetails = {
  characterId?: string | null
  item?: Component<Item>
  instance?: Component<ItemInstance>
  stats?: Component<ItemStats>
  sockets?: Component<Sockets>
  reusablePlugs?: Component<PlugSets>
}

export const inventoryComponents = [
  BungieComponent.ProfileInventories,
  BungieComponent.Characters,
  BungieComponent.CharacterInventories,
  BungieComponent.CharacterEquipment,
]
export const itemDefinition = 'DestinyInventoryItemDefinition'
export const postmasterBucket = 215593132
export const vaultBucket = 138197802
export const artifactBucket = 1506418338
export const subclassBucket = 3284755031
// Kinetic, energy and power. A kit lists them before the armor slots.
export const WEAPON_SLOTS = 3
export const ARMOR_SLOTS = 5
// Bungie's bucket hash for each gear slot.
export const gearSlots: Record<number, string> = hashes.buckets
export const classes = ['Titan', 'Hunter', 'Warlock']
export const weaponSlots = ['kinetic', 'energy', 'power'] as const
export const armorSlots = ['helmet', 'gauntlets', 'chest', 'legs', 'class item'] as const
const damageTypes = ['None', 'Kinetic', 'Arc', 'Solar', 'Void', 'Raid', 'Stasis', 'Strand']
const ammoTypes = ['None', 'Primary', 'Special', 'Heavy']

export const usableId = (value?: string): value is string => {
  return !!value && value !== '0'
}

export const requireCharacter = (profile: GearProfile, id: string) => {
  const character = profile.characters?.data?.[id]

  if (!character) throw new Error('That character is not on the selected Destiny membership.')
  return character
}

export const requireLoadout = (profile: GearProfile, id: string, slot: number) => {
  requireCharacter(profile, id)
  const loadout = profile.characterLoadouts?.data?.[id]?.loadouts[slot - 1]

  if (!loadout || !Array.isArray(loadout.items)) throw new Error('That loadout slot is unavailable.')
  return loadout
}

export const occupied = (loadout: Loadout) => {
  return loadout.items.some((item) => usableId(item.itemInstanceId))
}

export type OwnedItem = {
  itemInstanceId: string
  location: 'equipped' | 'inventory' | 'vault' | 'postmaster'
  characterId?: string
} & Item

export const listOwned = (profile: GearProfile) => {
  if (!profile.profileInventory?.data || !profile.characterInventories?.data || !profile.characterEquipment?.data) {
    throw new Error('Bungie did not return all inventory locations. Try checking inventory again.')
  }

  const items = new Map<string, OwnedItem>()

  const add = (entries: Item[], location: OwnedItem['location'], characterId?: string) => {
    for (const item of entries) {
      if (!usableId(item.itemInstanceId) || items.has(item.itemInstanceId)) continue
      items.set(item.itemInstanceId, {
        ...item,
        itemInstanceId: item.itemInstanceId,
        characterId,
        location: item.bucketHash === postmasterBucket ? 'postmaster' : location,
      })
    }
  }

  for (const [characterId, itemsOnCharacter] of Object.entries(profile.characterEquipment.data)) {
    add(itemsOnCharacter.items, 'equipped', characterId)
  }

  for (const [characterId, itemsOnCharacter] of Object.entries(profile.characterInventories.data)) {
    add(itemsOnCharacter.items, 'inventory', characterId)
  }

  add(profile.profileInventory.data.items, 'vault')
  return items
}

export const gearSummary = (item: Item, definition?: Definition, instance?: ItemInstance, stats?: ItemStats) => {
  return {
    itemId: item.itemInstanceId,
    itemHash: item.itemHash,
    name: definition?.displayProperties?.name,
    type: definition?.itemTypeDisplayName,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash],
    class: definition?.classType !== undefined ? classes[definition.classType] : undefined,
    rarity: definition?.inventory?.tierTypeName,
    tier: instance?.gearTier ?? undefined,
    power: instance?.primaryStat?.value,
    damage: damageTypes[instance?.damageType || definition?.defaultDamageType || -1],
    ammo: definition?.equippingBlock?.ammoType ? ammoTypes[definition.equippingBlock.ammoType] : undefined,
    energy: instance?.energy,
    locked: ((item.state ?? 0) & 1) !== 0,
    stats: stats ? Object.fromEntries(Object.entries(stats.stats).map(([hash, stat]) => [hash, stat.value])) : undefined,
  }
}

export const exotic = (row: { rarity?: string }) => row.rarity === 'Exotic'

// Bungie will not move this item: it is equipped or cannot be transferred.
export const transferBlocked = (item: { transferStatus?: number }) => !!((item.transferStatus ?? 0) & TRANSFER_BLOCKED)
