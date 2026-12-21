import type { Definition } from '../game.ts'
import catalog from './catalog.json' with { type: 'json' }
import { artifactBucket } from './inventory.ts'

// The gear snapshot generated from Bungie's manifest by scripts/catalog.mjs. Rows are positional to keep the
// file small, so every read of one goes through this module.
const gear: Record<number, (string | number | null)[]> = catalog.gear
const plugs: Record<number, (string | null)[]> = catalog.plugs
const layouts: Record<number, number> = catalog.sockets
const artifacts: Record<number, string | null> = catalog.artifacts
const omitted = new Set(catalog.other)

export const catalogVersion = catalog.version

export const catalogName = (hash: number) => {
  return gear[hash]?.[0]?.toString()
}

// Items the manifest has but the snapshot leaves out on purpose. They are never worth a live lookup.
export const catalogOmits = (hash: number) => {
  return omitted.has(hash)
}

export const catalogPlug = (hash: number) => {
  const row = plugs[hash]

  if (row) return { hash, name: row[0]!, type: row[1] ?? '', effect: row[2] ?? '', category: row[3] ?? '' }
}

export const catalogDefinition = (hash: number): Definition | undefined => {
  const row = gear[hash]

  if (!row) return
  const [name, type, label, bucket, tier, cls, ammo, damage, intrinsic, unique] = row

  return {
    displayProperties: { name: String(name) },
    itemType: Number(type),
    itemTypeDisplayName: String(label ?? ''),
    inventory: { bucketTypeHash: Number(bucket), tierTypeName: String(tier ?? '') },
    classType: Number(cls),
    defaultDamageType: Number(damage),
    intrinsicHash: Number(intrinsic),
    equippingBlock: { ammoType: Number(ammo), uniqueLabelHash: Number(unique) },
  }
}

// A definition with its socket layout, enough to plan a build without the live manifest.
export const planningDefinition = (hash: number): Definition | undefined => {
  const name = artifacts[hash]
  const base = name ? { displayProperties: { name }, inventory: { bucketTypeHash: artifactBucket } } : catalogDefinition(hash)

  if (!base) return
  const entries = catalog.layouts[layouts[hash]]

  if (!entries) return base
  return {
    ...base,
    sockets: {
      socketEntries: entries.map(([set, initial]) => ({
        reusablePlugSetHash: set || undefined,
        singleInitialItemHash: initial || undefined,
      })),
    },
  }
}
