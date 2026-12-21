import { writeFile } from 'node:fs/promises'

// Index the installed masterwork plug, since a single Exotic can have multiple generations.
export const writeArmorEnergy = async (db) => {
  const rows = {}

  for (const [hash, { plug }] of Object.entries(db)) {
    const category = plug?.plugCategoryIdentifier
    const capacity = plug?.energyCapacity?.capacityValue

    if (!capacity || !category?.startsWith('v460.plugs.armor.masterworks')) continue
    const generation = category.endsWith('.masterworks') ? 3 : category.includes('.stat.resistance_') ? 2 : 0

    if (generation) rows[hash] = [generation, capacity, plug.plugCategoryHash, plug.insertionMaterialRequirementHash]
  }

  if (!Object.keys(rows).length) throw new Error('No armor energy definitions.')
  await writeFile(
    'src/domain/builds/armorEnergy.json',
    `{\n${Object.entries(rows)
      .map(([id, row]) => `${JSON.stringify(id)}:${JSON.stringify(row)}`)
      .join(',\n')}\n}\n`,
  )
}
