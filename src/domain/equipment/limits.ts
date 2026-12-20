import type { Definition } from '../game.ts'
import { type Item, type OwnedItem, gearSlots } from '../inventory/inventory.ts'

export function equipLimit(definition?: Definition) {
  const block = definition?.equippingBlock
  if (block?.uniqueLabelHash && block.uniqueLabelHash !== 2166136261) return String(block.uniqueLabelHash)
  if (block?.uniqueLabel) return block.uniqueLabel
  if (definition?.inventory?.tierType === 6 || definition?.inventory?.tierTypeName === 'Exotic')
    return definition.itemType === 2 ? '761097285' : '4017842899'
}

export function isSpare(definition: Definition | undefined, cls: number) {
  const tier = definition?.inventory
  return (
    !!definition &&
    !equipLimit(definition) &&
    (tier?.tierType === 5 || tier?.tierTypeName === 'Legendary') &&
    (definition.classType === undefined || definition.classType === 3 || definition.classType === cls)
  )
}

export function releaseOrder(
  current: { item: Item; definition?: Definition }[],
  selection: { item: OwnedItem; slot: string; definition: Definition }[],
) {
  return current.flatMap(({ item, definition }) => {
    const slot = gearSlots[item.bucketHash]
    const replacement = selection.find((p) => p.slot === slot)
    const limit = equipLimit(definition)
    return limit && replacement && selection.some((p) => p.slot !== slot && equipLimit(p.definition) === limit)
      ? [replacement.item.itemInstanceId]
      : []
  })
}
