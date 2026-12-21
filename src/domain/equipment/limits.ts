import type { Definition } from '../game.ts'
import { type Item, type OwnedItem, gearSlots } from '../inventory/inventory.ts'

// Bungie's FNV offset basis, which the API uses for "no unique label".
export const NO_UNIQUE_LABEL_HASH = 2166136261
const EXOTIC_TIER_TYPE = 6
const LEGENDARY_TIER_TYPE = 5
const ARMOR_ITEM_TYPE = 2
const UNKNOWN_CLASS_TYPE = 3

export const equipLimit = (definition?: Definition) => {
  const block = definition?.equippingBlock

  if (block?.uniqueLabelHash && block.uniqueLabelHash !== NO_UNIQUE_LABEL_HASH) return String(block.uniqueLabelHash)
  if (block?.uniqueLabel) return block.uniqueLabel
  if (definition?.inventory?.tierType === EXOTIC_TIER_TYPE || definition?.inventory?.tierTypeName === 'Exotic')
    return definition.itemType === ARMOR_ITEM_TYPE ? '761097285' : '4017842899'
}

export const isSpare = (definition: Definition | undefined, cls: number) => {
  const tier = definition?.inventory

  return (
    !!definition &&
    !equipLimit(definition) &&
    (tier?.tierType === LEGENDARY_TIER_TYPE || tier?.tierTypeName === 'Legendary') &&
    (definition.classType === undefined || definition.classType === UNKNOWN_CLASS_TYPE || definition.classType === cls)
  )
}

export const releaseOrder = (
  current: { item: Item; definition?: Definition }[],
  selection: { item: OwnedItem; slot: string; definition: Definition }[],
) => {
  return current.flatMap(({ item, definition }) => {
    const slot = gearSlots[item.bucketHash]
    const replacement = selection.find((p) => p.slot === slot)
    const limit = equipLimit(definition)

    return limit && replacement && selection.some((p) => p.slot !== slot && equipLimit(p.definition) === limit)
      ? [replacement.item.itemInstanceId]
      : []
  })
}
