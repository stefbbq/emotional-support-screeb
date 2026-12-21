import { writeFile } from 'node:fs/promises'

// Only labels and cosmetic categories. A manifest entry never implies ownership.
export const writeFashion = async (db) => {
  const rows = []

  for (const [hash, d] of Object.entries(db)) {
    const category = d.plug?.plugCategoryIdentifier,
      name = d.displayProperties?.name

    const kind = category === 'shader' ? 'shader' : category?.startsWith('armor_skins_') ? 'ornament' : null

    if (kind && name) rows.push(`${JSON.stringify(hash)}:${JSON.stringify([kind, name])}`)
  }

  if (rows.length < 5000) throw Error('Incomplete fashion catalog')
  await writeFile('src/domain/inventory/fashion.json', `{\n${rows.join(',\n')}\n}\n`)
}
