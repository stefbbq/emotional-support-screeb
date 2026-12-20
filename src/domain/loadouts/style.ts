import type { LoadoutPresets } from '../game.ts'
import { NO_UNIQUE_LABEL_HASH } from '../equipment/limits.ts'
import { type Loadout, occupied } from '../inventory/inventory.ts'

export type Appearance = {
  preserve?: boolean
  name?: string
  color?: string
  icon?: string
}
export type PresetIds = {
  nameHash: number
  colorHash: number
  iconHash: number
}

const LOADOUT_SLOTS = 20
const LOADOUT_COLUMNS = 4

// Optional organization for the first 20 slots. A preset name does not prove
// which subclass was saved. This helper only labels positions the API returned.
export function elementPosition(slot: number) {
  if (!Number.isInteger(slot) || slot < 1 || slot > LOADOUT_SLOTS) return
  const row = Math.floor((slot - 1) / LOADOUT_COLUMNS),
    column = (slot - 1) % LOADOUT_COLUMNS
  return {
    row: row + 1,
    column: column + 1,
    element: ['Solar', 'Arc', 'Void', 'Stasis', 'Strand'][row],
    role: ['Primary', 'Secondary or Prismatic', 'Tertiary or Prismatic', 'PvP, fourth or Prismatic'][column],
  }
}

// Bungie only gives the swatches and icon images, so use readable aliases tied to
// stable hashes. Unknown options are still selectable by their decimal hash.
const names: Record<number, string> = {
  752612103: 'Alpha',
  752612102: 'Beta',
  752612101: 'Gamma',
  752612100: 'Delta',
  752612099: 'Epsilon',
  2755629633: 'PvE',
  2755629638: 'PvP',
  2755629639: 'Stasis',
  2755629636: 'Solar',
  2755629637: 'Arc',
  2755629642: 'Void',
  2755629643: 'Strand',
  2738852079: 'Prismatic',
  2738852078: 'Support',
  752612098: 'Vanguard',
  752612097: 'Crucible',
  752612096: 'Gambit',
  752612111: 'Raid',
  752612110: 'Dungeon',
  2755629634: 'Trials',
  2755629635: 'Nightfall',
  2755629632: 'Strike',
}
const colors: Record<number, string> = {
  3871954967: 'Charcoal',
  3871954966: 'Silver',
  3871954965: 'Gray',
  3871954964: 'Cyan',
  3871954963: 'Slate',
  3871954962: 'Sky',
  3871954961: 'Blue',
  3871954960: 'Navy',
  3871954975: 'Gold',
  3871954974: 'Bronze',
  1693821586: 'Forest',
  1693821587: 'Teal',
  1693821584: 'Green',
  1693821585: 'Orange',
  1693821590: 'Rose',
  1693821591: 'Plum',
  1693821588: 'Purple',
  1693821589: 'Indigo',
  1693821594: 'Red',
  1693821595: 'Maroon',
  1677044031: 'Pink',
  1677044030: 'Berry',
}
const icons: Record<number, string> = {
  1143786718: 'Arc',
  1143786719: 'Solar',
  1143786712: 'Void',
  1143786713: 'Stasis',
  1143786714: 'Strand',
  814121290: 'Prismatic',
}
const palette: Record<string, string> = { Arc: 'Cyan', Solar: 'Orange', Void: 'Purple', Stasis: 'Blue', Strand: 'Green', Prismatic: 'Pink' }
export const elements: Record<string, string[]> = {
  Void: ['Voidwalker', 'Nightstalker', 'Sentinel'],
  Solar: ['Dawnblade', 'Gunslinger', 'Sunbreaker'],
  Arc: ['Stormcaller', 'Arcstrider', 'Striker'],
  Strand: ['Broodweaver', 'Threadrunner', 'Berserker'],
  Stasis: ['Shadebinder', 'Revenant', 'Behemoth'],
}
export function elementOf(name?: string) {
  const normalized = name?.trim().toLowerCase()
  if (normalized?.startsWith('prismatic')) return 'Prismatic'
  return Object.keys(elements).find((e) => [e, ...elements[e]].some((s) => s.toLowerCase() === normalized))
}
export function describeStyle(ids: PresetIds) {
  return {
    name: names[ids.nameHash] ?? String(ids.nameHash),
    color: colors[ids.colorHash] ?? String(ids.colorHash),
    icon: icons[ids.iconHash] ?? String(ids.iconHash),
  }
}
export function presetMenu(p: LoadoutPresets) {
  const options = (values: number[], labels: Record<number, string>) =>
    values.filter((v) => v && v !== NO_UNIQUE_LABEL_HASH).map((hash) => ({ hash, label: labels[hash] ?? String(hash) }))
  return {
    names: options(p.loadoutNameHashes, names),
    colors: options(p.loadoutColorHashes, colors),
    icons: options(p.loadoutIconHashes, icons),
  }
}
export function chooseStyle(p: LoadoutPresets, row: Loadout, used: number[], theme?: string, choice?: Appearance, preserve = true) {
  const menu = presetMenu(p)
  function pick(list: typeof menu.names, value: number, requested?: string, preferred?: string, unique = false) {
    if (!list.length) throw new Error('No valid presets available. No change sent.')
    const match = (s?: string) => list.find((o) => o.label.toLowerCase() === s?.toLowerCase() || String(o.hash) === s)
    if (requested) {
      const found = match(requested)
      if (!found) throw new Error(`Unknown preset "${requested}". Choose from ${list.map((o) => o.label).join(', ')}`)
      return found.hash
    }
    if (preserve && occupied(row) && list.some((o) => o.hash === value)) return value
    const allowed = (hash: number) => !unique || !used.includes(hash)
    const wanted = match(preferred)
    if (wanted) return wanted.hash
    const candidates = unique ? list.filter((o) => o.label !== 'Prismatic' && !Object.hasOwn(elements, o.label)) : list
    return candidates.find((o) => allowed(o.hash))?.hash ?? candidates[0]?.hash ?? list[0].hash
  }
  return {
    nameHash: pick(menu.names, row.nameHash, choice?.name, theme, true),
    colorHash: pick(menu.colors, row.colorHash, choice?.color, palette[theme ?? '']),
    iconHash: pick(menu.icons, row.iconHash, choice?.icon, theme),
  }
}
