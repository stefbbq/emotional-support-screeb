// Rebuild the small, public English item index. Never read or store player profiles here.
import { readFile, writeFile } from 'node:fs/promises'

import { writeFashion } from './fashionCatalog.mjs'
import { writeArmorEnergy } from './armorEnergy.mjs'
import { buildIndexes } from './indexes.mjs'

const origin = 'https://www.bungie.net'
const local = process.argv.includes('--offline')

const read = async (name, path, headers) => {
  if (local) return JSON.parse(await readFile(`.local/${name}.json`, 'utf8'))
  if (!path.startsWith('/common/destiny2_content/') && path !== '/Platform/Destiny2/Manifest/') throw Error('Unexpected manifest path')
  const response = await fetch(origin + path, { headers, redirect: 'error', signal: AbortSignal.timeout(120000) })

  if (!response.ok) throw Error(`Manifest download failed ${response.status}`)
  return response.json()
}

const manifest = local
  ? await read('game-manifest')
  : (
      await read('manifest', '/Platform/Destiny2/Manifest/', {
        'X-API-Key': process.env.BUNGIE_API_KEY || (await readFile('.bungie-api-key', 'utf8')).trim(),
      })
    ).Response

const paths = manifest.jsonWorldComponentContentPaths.en
const db = await read('DestinyInventoryItemDefinition', paths.DestinyInventoryItemDefinition)
const perks = await read('DestinySandboxPerkDefinition', paths.DestinySandboxPerkDefinition)

await buildIndexes(read, manifest, db, perks)
await writeArmorEnergy(db)
await writeFashion(db)

const gear = {},
  plugs = {},
  other = []

const costs = {}

// Compact layouts for read-only planning. Unlocks always come from the player profile.
const layouts = [],
  layoutIds = new Map(),
  sockets = {},
  artifacts = {}

for (const [hash, d] of Object.entries(db)) {
  const { name, description } = d.displayProperties ?? {}

  if (d.plug?.plugCategoryIdentifier?.startsWith('enhancements.v2_') && name && (d.plug.energyCost || name === 'Empty Mod Socket')) {
    costs[hash] = [name, d.plug.energyCost?.energyCost ?? 0, d.plug.plugCategoryIdentifier.slice(16)]
  }

  const artifact = d.inventory?.bucketTypeHash === 1506418338

  if (artifact) artifacts[hash] = name

  if (artifact || d.itemType === 2 || d.itemType === 16) {
    const entries = (d.sockets?.socketEntries ?? []).map((s) => [s.reusablePlugSetHash ?? 0, artifact ? (s.singleInitialItemHash ?? 0) : 0])
    const key = JSON.stringify(entries)

    if (!layoutIds.has(key)) layoutIds.set(key, layouts.push(entries) - 1)
    sockets[hash] = layoutIds.get(key)
  }

  if ([2, 3, 16].includes(d.itemType)) {
    const intrinsic = d.sockets?.socketEntries.find(
      (s) =>
        db[s.singleInitialItemHash]?.displayProperties.name && db[s.singleInitialItemHash]?.plug?.plugCategoryIdentifier === 'intrinsics',
    )

    gear[hash] = [
      name,
      d.itemType,
      d.itemTypeDisplayName,
      d.inventory?.bucketTypeHash,
      d.inventory?.tierTypeName,
      d.classType,
      d.equippingBlock?.ammoType,
      d.defaultDamageType,
      intrinsic?.singleInitialItemHash,
      d.equippingBlock?.uniqueLabelHash,
    ]
  } else {
    other.push(+hash)
    if (
      !d.plug ||
      !name ||
      !(
        /trait|intrinsic|aspect|fragment|mod|ability|grenade|melee|perk/i.test(d.itemTypeDisplayName) ||
        /supers|abilities|grenades|aspects|fragments|melee|intrinsics|frames|^(scopes|barrels|magazines(?:_gl)?|batteries|tubes|guards|bowstrings|hafts|arrows|blades|bolts|rails|grips|stocks|catalysts)$/.test(
          d.plug.plugCategoryIdentifier,
        )
      )
    )
      continue
    const effect = description || d.perks?.map((k) => perks[k.perkHash]?.displayProperties?.description).find(Boolean)

    plugs[hash] = [name, d.itemTypeDisplayName, effect || '', d.plug.plugCategoryIdentifier]
  }
}

if (Object.keys(gear).length < 5000 || !plugs[2321824287]?.[2]) throw Error('Incomplete item catalog')

const rows = (data) =>
  Object.entries(data)
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
    .join(',\n')

const out = `{"version":${JSON.stringify(manifest.version)},\n"gear":{\n${rows(gear)}\n},\n"plugs":{\n${rows(
  plugs,
)}\n},\n"other":${JSON.stringify(other)},\n"layouts":${JSON.stringify(layouts)},\n"sockets":${JSON.stringify(
  sockets,
)},\n"artifacts":${JSON.stringify(artifacts)}}\n`

await writeFile('src/domain/inventory/catalog.json', out)
await writeFile('src/domain/builds/modCosts.json', `{\n${rows(costs)}\n}\n`)
console.log(manifest.version, Object.keys(gear).length, 'items', Object.keys(plugs).length, 'plugs', out.length, 'characters')
