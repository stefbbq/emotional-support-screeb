import scoring from '../scoring.json' with { type: 'json' }
import wishlist from './wishlist.json' with { type: 'json' }
import type { GearProfile } from '../inventory/inventory.ts'

const CHAR_CODE_A = 65
// The first character of a wishlist combination says which modes it suits.
const PVE_FLAG = 1
const PVP_FLAG = 2
const MIN_MATCHED_SOCKETS = 2

const byItem: Record<string, string[]> = wishlist.rows

export const wishlistSource = `https://github.com/48klocs/dim-wish-list-sources/blob/${wishlist.revision}/voltron.txt`

export const ownedPlugs = (profile: GearProfile, id: string) => {
  const slots = profile.itemComponents?.sockets?.data?.[id]?.sockets
  const reusable = profile.itemComponents?.reusablePlugs?.data?.[id]?.plugs
  const result: { index: number; hash: number; active: boolean }[] = []

  for (const [index, s] of (slots ?? []).entries()) {
    if (s.isEnabled === false || s.isVisible === false) continue
    if (s.plugHash) result.push({ index, hash: s.plugHash, active: true })

    for (const p of reusable?.[index] ?? []) {
      if (p.plugItemHash !== s.plugHash && p.canInsert === true && !p.insertFailIndexes?.length)
        result.push({ index, hash: p.plugItemHash, active: false })
    }
  }

  return { plugs: result, hasSockets: !!slots?.length, hasAlternates: !!reusable }
}

export const wishlistMatch = (itemHash: number, plugs: ReturnType<typeof ownedPlugs>['plugs'], mode?: string) => {
  const row = byItem[itemHash]

  if (!row) return
  const [dictionary, combinations] = row
  const hashes = dictionary.split(',').map(Number)
  const lookup = new Map<string, typeof plugs>()

  for (const p of plugs) {
    const index = hashes.indexOf(p.hash)

    if (index < 0) continue
    const key = String.fromCharCode(CHAR_CODE_A + index)

    lookup.set(key, [...(lookup.get(key) ?? []), p])
  }

  let best: { score: number; mode: string; matches: typeof plugs } | undefined

  if (lookup.size >= MIN_MATCHED_SOCKETS)
    for (const row of combinations.split('.')) {
      const flag = Number(row[0])

      if (mode && !(flag & (mode === 'pve' ? PVE_FLAG : PVP_FLAG))) continue
      const matches: typeof plugs = []

      for (let i = 1; i < row.length; i++) {
        const match = lookup.get(row[i])?.find((p) => !matches.some((m) => m.index === p.index))

        if (!match) break
        matches.push(match)
      }

      if (matches.length !== row.length - 1) continue
      const score = matches.length * scoring.wishlist.perMatch + matches.filter((p) => p.active).length

      if (!best || score > best.score) best = { score, mode: ['unspecified', 'pve', 'pvp', 'both'][flag], matches }
    }

  return best ?? null
}

export const savedSlots = (profile: GearProfile) => {
  const uses = new Map<string, { characterId: string; slot: number }[]>()
  const loadouts = profile.characterLoadouts?.data

  for (const [characterId, entries] of Object.entries(loadouts ?? {})) {
    for (const [slot, row] of entries.loadouts.entries())
      for (const item of row.items) {
        const id = item.itemInstanceId

        if (id && id !== '0') uses.set(id, [...(uses.get(id) ?? []), { characterId, slot: slot + 1 }])
      }
  }

  const complete = !!loadouts && !!profile.characters?.data && Object.keys(profile.characters.data).every((id) => !!loadouts[id]?.loadouts)

  return { uses, complete }
}
