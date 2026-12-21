import scoring from '../scoring.json' with { type: 'json' }
import catalog from './fashion.json' with { type: 'json' }

export const slots = ['helmet', 'gauntlets', 'chest', 'legs', 'class item'] as const
export const kinds = ['shader', 'ornament'] as const
export type Slot = (typeof slots)[number]
export type Kind = (typeof kinds)[number]
export type Look = Partial<Record<Slot, Partial<Record<Kind, number>>>>
export type Preset = { name: string; look: Look }
export type Option = { hash: number; name: string; kind: Kind }
export type Channel = { index: number; current: number; options: Option[] }
export type Piece = { slot: Slot; itemId: string; name: string; equipped: boolean; channels: Partial<Record<Kind, Channel>> }
const MIN_WORD_LENGTH = 3

const labels: Record<number, string[]> = catalog

export const cosmetic = (hash: number): Option | undefined => {
  const row = labels[hash]

  return row && { hash, kind: row[0] as Kind, name: row[1] }
}

// Curated anchors for the names in the manifest. These are suggestions, not
// sampled colors: dyes render differently on fabric, metal and exotic pieces.
const themes: [RegExp, string, string][] = [
  [
    /cowboy|western|gunslinger|outlaw|frontier|desperado|ranger/,
    'Gambit Leather|Vintage Timber|Tangled Rust|Rusted Iron|leather|copper',
    'tm-earp|tm-moss|tm-cogburn|tex mechanica|lucky|mechanik|frontier|wrangler',
  ],
  [
    /black|shadow|goth|stealth|assassin|dark|spectral/,
    'Superblack|Erebos Glance|Amethyst Veil|Jacarina|black|midnight',
    'assassin|shadow|spectral|night|wraith|stealth|dusk',
  ],
  [
    /cyber|electric|neon|tech|robot|ninja/,
    'Ultra Plasmic|Iridescent Coral|Neopop Wave|carbon|chrome',
    'cyber|couturier|mechan|tech|veist|phenotype|celestial|braytech',
  ],
  [
    /knight|medieval|royal|regal|gold/,
    "Calus's Selected|Calus's Treasured|Gold Leaf|gilded|gold",
    'iron|wolf|knight|king|royal|regal|solstice',
  ],
  [/prismatic|rainbow|iridescent/, 'Iridescent Coral|Neopop Wave|Gambit Jadestone|iridescent|prism', 'prism|celestial|dawning|solstice'],
  [
    /solar|fire|flame|orange|sunset/,
    'Tangerine Gloss|Solar Shrapnel|Copper and Blood|sunset|solar|flame',
    'solar|sun|fire|flame|phoenix|burning',
  ],
  [/arc\b|lightning|blue/, 'Blue Geometry|Frumious Blue|Blueshift Dreams|blue|arc', 'arc|volt|lightning|thunder|storm'],
  [/void|purple|violet/, 'Amethyst Veil|Amethyst Bloom|Lunar Gloom|violet|purple', 'void|shadow|night|neoteric|abyss'],
  [
    /stasis|frost|frozen|ice\b|winter|snow/,
    'First Frost|Gilded Frost|Polycarbon Powder|frost|ice|snow',
    'frost|ice|winter|cryst|dawning|arctic',
  ],
  [/strand|green|emerald|jade/, 'Gambit Jadestone|Atmospheric Glow|Jademurmur|jade|green', 'strand|woven|weave|forest|wild|leaf'],
  [/white|pearl|angel/, 'Bitterpearl|Honors of the Nine|Gift of the Nine|white|pearl', 'angel|celestial|light|dawning'],
  [/red|blood|crimson/, 'Crimson Valor|Carbon Blood|Crucible Carmine|red|crimson', 'blood|crimson|scarlet|crucible'],
]

export const normalize = (s: string) => s.toLowerCase().trim().replaceAll('’', "'")

const score = (option: Option, goal: string) => {
  const name = normalize(option.name)

  if (name.startsWith('default ')) return 0
  if (goal.includes(name)) return scoring.fashion.exactName

  const words = goal
    .split(/[^a-z0-9]+/)
    .filter(
      (w) =>
        w.length >= MIN_WORD_LENGTH &&
        !['the', 'and', 'for', 'with', 'armor', 'warlock', 'titan', 'hunter', 'look', 'like', 'make', 'space'].includes(w),
    )

  let points = words.filter((w) => name.includes(w)).length * scoring.fashion.perWord

  for (const [match, shaders, ornaments] of themes) {
    if (!match.test(goal)) continue

    const rank = (option.kind === 'shader' ? shaders : ornaments)
      .toLowerCase()
      .split('|')
      .findIndex((tag) => name.includes(tag))

    if (rank >= 0) points += scoring.fashion.theme - rank
  }

  return points
}

export const designLook = (pieces: Piece[], brief: string) => {
  const look: Look = {},
    goal = normalize(brief)

  // Prefer one shader that works across the outfit, then per-piece alternatives.
  const coverage = new Map<number, number>()

  for (const piece of pieces) for (const o of piece.channels.shader?.options ?? []) coverage.set(o.hash, (coverage.get(o.hash) ?? 0) + 1)

  for (const piece of pieces)
    for (const kind of kinds) {
      const best = piece.channels[kind]?.options
        .map((o) => ({ o, score: score(o, goal) * (coverage.get(o.hash) ?? 1) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.o.hash - b.o.hash)[0]

      if (best) (look[piece.slot] ??= {})[kind] = best.o.hash
    }

  return look
}

export const planLook = (pieces: Piece[], wanted: Look) => {
  const issues: string[] = [],
    changes = [],
    sockets = [],
    outfit: Look = {},
    preview = []

  for (const slot of slots) {
    const piece = pieces.find((p) => p.slot === slot)

    if (!piece && wanted[slot]) issues.push(`Missing armor for ${slot}.`)
    if (!piece) continue

    for (const kind of kinds) {
      const channel = piece.channels[kind],
        requested = wanted[slot]?.[kind]

      if (!channel) {
        if (requested) issues.push(`${slot} has no available ${kind} socket.`)
        continue
      }

      const hash = requested ?? channel.current
      const choice = channel.options.find((o) => o.hash === hash)

      if (!choice) {
        issues.push(`${cosmetic(hash)?.name ?? hash} is locked, unverified or incompatible with ${piece.name} (${slot}).`)
        continue
      }

      const { itemId, name } = piece

      ;(outfit[slot] ??= {})[kind] = hash
      preview.push({ slot, itemId, armor: name, kind, from: cosmetic(channel.current)?.name ?? channel.current, to: choice.name, hash })
      const socket = { itemId, socketIndex: channel.index, plugHash: hash }

      // A previous build in a collection may change even currently matching sockets.
      if (requested) sockets.push(socket)
      if (hash !== channel.current) changes.push(socket)
    }
  }

  if (!preview.length && !issues.length) issues.push('No supported armor cosmetics were visible.')
  return { outfit, preview, issues, changes, sockets, ready: !issues.length }
}
