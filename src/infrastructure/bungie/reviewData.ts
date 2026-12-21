import type { Definition } from '../../domain/game.ts'
import { itemDefinition } from '../../domain/inventory/inventory.ts'

// Only the Prismatic subclass and adventure plugs use the real IDs required by prismatic.ts.
// Other IDs, rolls, objectives, and the rotation are synthetic examples, not live game data.
export const warlock = '70001'
export const member = '70000'
export const lockedAspect = 790664812
export const demoJournal: import('../../application/progression/journey.ts').Catalog = {
  titles: { 96: ['Pathfinder', 97, [83, 84], 2, 'Vanguard'] },
  records: {
    83: ['Nightfall completions', 'triumph', 'Finish two Nightfalls.', 0, '', '', 'Vanguard'],
    84: ['Champion victories', 'triumph', 'Defeat five champions.', 0, '', '', 'Vanguard'],
    85: ['Weekly strikes', 'seasonal', 'Finish three strikes.', 0, 'Ends at weekly reset.', '', 'Vanguard'],
    86: ['Sample Catalyst', 'catalyst', 'Defeat targets.', 0, '', 'Sample Nightfall', 'Exotic Catalysts'],
    87: ['Sample Pattern', 'pattern', 'Extract Deepsight Resonance.', 0, '', '', 'Crafting'],
  },
  collections: { 88: ['Sample reward', 599, 'Sample Nightfall', 0, 'Helmet', 'Legendary', 'Vanguard'] },
}
export const definitions = new Map<string, Definition>()

const define = (type: string, hash: number, name: string, extra: Definition = {}, description?: string) => {
  definitions.set(`${type}/${hash}`, { displayProperties: { name, description }, ...extra })
}

define('DestinyGuardianRankDefinition', 8, 'Justiciar', { rankNumber: 8, presentationNodeHash: 81 })
define('DestinyPresentationNodeDefinition', 81, 'Rank 8', {
  children: { records: [82, 83, 84].map((recordHash) => ({ recordHash })) },
})
define('DestinyRecordDefinition', 83, 'Nightfall completions', {}, 'Complete two Nightfalls from the Vanguard screen.')
define('DestinyRecordDefinition', 84, 'Champion victories')
define('DestinyMilestoneDefinition', 85, 'Nightfall (sample rotation)')
define('DestinyActivityDefinition', 86, 'The Glassway', { activityLightLevel: 450 })
define(itemDefinition, 87, 'Xenology')
define(itemDefinition, 98, 'Return to Xûr', { itemType: 12 }, 'Speak to Xûr.')
define(
  itemDefinition,
  88,
  'A Question',
  {
    itemType: 12,
    setData: { questLineName: 'Xenology', itemList: [{ itemHash: 88 }, { itemHash: 98 }] },
    value: { itemValue: [{ itemHash: 89, quantity: 1 }] },
  },
  'Finish Vanguard activities, then return to Xûr.',
)
define(itemDefinition, 89, 'Exotic Cipher')
define('DestinyLoadoutNameDefinition', 90, 'Vanguard', { name: 'Vanguard' })
for (const [hash, name] of [
  [2755629636, 'Solar'],
  [2755629642, 'Void'],
  [2738852078, 'Support'],
] as const)
  define('DestinyLoadoutNameDefinition', hash, name, { name })
define('DestinyStatDefinition', 91, 'Health')
define('DestinyStatDefinition', 92, 'Grenade')

const perks: Record<number, string> = {
  101: 'Outlaw',
  102: 'Frenzy',
  103: 'Explosive Payload',
  104: 'Firefly',
  105: 'Rapid Hit',
  1285086138: 'Empty Mod Socket',
  2485657760: 'Firepower',
  3726719281: 'Bolstering Detonation',
  106: 'Heal Clip',
  107: 'Incandescent',
  108: 'Auto-Loading Holster',
  109: 'Explosive Light',
  110: 'Reconstruction',
  111: 'Bait and Switch',
  112: 'Snapshot Sights',
  113: 'Vorpal Weapon',
  201: 'Health Mod',
  202: 'Grenade Mod',
  203: 'Solar Siphon',
  204: 'Heavy Ammo Finder',
  205: 'Firepower',
  206: 'Bolstering Detonation',
  207: 'Solar Resistance',
  208: 'Concussive Dampener',
  209: 'Recuperation',
  210: 'Solar Weapon Surge',
  211: 'Time Dilation',
  212: 'Reaper',
  301: 'Song of Flame',
  302: 'Well of Radiance',
  303: 'Touch of Flame',
  304: 'Icarus Dash',
  305: 'Heat Rises',
  306: 'Solar Grenade',
  307: 'Healing Rift',
  308: 'Phoenix Dive',
  309: 'Feed the Void',
  310: 'Bleak Watcher',
  311: 'Ember of Empyrean',
  312: 'Ember of Solace',
  790664810: "Weaver's Call",
  790664812: 'Lightning Surge',
  1869939001: 'Needlestorm',
  1869939007: 'Stormtrance',
  3040080535: 'Healing Grenade',
  3644045871: 'Arcane Needle',
}

for (const [key, name] of Object.entries(perks)) {
  const hash = Number(key)
  const mod = (hash >= 200 && hash < 300) || [1285086138, 2485657760, 3726719281].includes(hash)

  define(itemDefinition, hash, name, {
    itemTypeDisplayName: mod ? 'Armor mod' : hash < 200 ? 'Weapon perk' : 'Subclass option',
    plug: mod
      ? { energyCost: { energyCost: hash === 1285086138 ? 0 : hash === 3726719281 ? 2 : 3 } }
      : hash === lockedAspect
        ? { insertionRules: [{ failureMessage: 'Not Yet Unlocked' }] }
        : {},
  })
}

type Gear = {
  hash: number
  bucket: number
  power: number
  damage?: number
  choices: number[][]
}
export const gear: Record<string, Gear> = {}

const add = (
  id: string,
  hash: number,
  bucket: number,
  name: string,
  type: string,
  power: number,
  choices: number[][],
  damage?: number,
  ammoType?: number,
  exotic = false,
) => {
  const subclass = bucket === 3284755031

  if (!damage && !subclass) {
    choices.push([2325217837, 1335424935, 2653012761], [702981643, ...(bucket === 3448274439 ? [2014814167] : [])])
  }

  gear[id] = { hash, bucket, power, choices, damage }
  define(itemDefinition, hash, name, {
    itemType: subclass ? 16 : damage ? 3 : 2,
    itemTypeDisplayName: type,
    classType: damage ? 3 : 2,
    inventory: { bucketTypeHash: bucket, tierTypeName: exotic ? 'Exotic' : 'Legendary' },
    equippingBlock: { ammoType, uniqueLabel: exotic ? 'exotic-armor' : undefined },
    sockets: { socketEntries: choices.map(() => ({})) },
  })
}

add('1001', 501, 1498876634, 'Hung Jury SR4', 'Scout Rifle', 445, [[101], [104]], 1, 1)
add('1002', 502, 2465295065, 'Luna’s Howl', 'Hand Cannon', 449, [[106], [107]], 3, 1)
add(
  '1003',
  503,
  953998645,
  'Apex Predator',
  'Rocket Launcher',
  448,
  [
    [108, 110],
    [109, 111],
  ],
  3,
  3,
)
add('1004', 504, 3448274439, 'Vanguard Helm', 'Helmet', 445, [
  [201, 202],
  [203, 204],
])
add('1005', 505, 3551918588, 'Vanguard Gloves', 'Gauntlets', 447, [
  [202, 201],
  [1285086138, 2485657760, 3726719281],
])
add('1006', 506, 14239492, 'Vanguard Robes', 'Chest Armor', 445, [
  [201, 202],
  [207, 208],
])
add('1007', 507, 20886954, 'Vanguard Boots', 'Leg Armor', 448, [
  [201, 202],
  [209, 210],
])
add('1008', 508, 1585787867, 'Vanguard Bond', 'Class Item', 447, [
  [202, 201],
  [212, 211],
])
add('1009', 3893112950, 3284755031, 'Prismatic Warlock', 'Subclass', 0, [
  [1869939001, 1869939007],
  [309],
  [310, 790664810, lockedAspect],
  [3040080535],
  [3644045871],
  [307, 308],
])
add('1010', 510, 3284755031, 'Dawnblade', 'Solar Subclass', 0, [[301, 302], [303], [304, 305], [306, 3040080535], [307, 308], [311, 312]])
add(
  '1011',
  501,
  1498876634,
  'Hung Jury SR4',
  'Scout Rifle',
  450,
  [
    [105, 101],
    [103, 102],
  ],
  1,
  1,
)
add(
  '1012',
  512,
  14239492,
  'Phoenix Protocol',
  'Chest Armor',
  450,
  [
    [202, 201],
    [207, 208],
  ],
  undefined,
  undefined,
  true,
)
add('1013', 513, 1498876634, 'The Supremacy', 'Sniper Rifle', 450, [[112], [113]], 1, 2)
add('1014', 501, 1498876634, 'Hung Jury SR4', 'Scout Rifle', 446, [[105], [104]], 1, 1)

export const plug = (plugItemHash: number) => {
  return plugItemHash === lockedAspect ? { plugItemHash, canInsert: false, insertFailIndexes: [0] } : { plugItemHash, canInsert: true }
}
