// The tools that change saved data or gear outside a build: preferences, moves, sockets and loadout slots.
import { z } from 'zod'

import { membershipId } from './schemas.ts'
import { type Add, type Handlers, outfitShapes, target } from './toolEntries.ts'

export const registerGear = (add: Add, h: Handlers) => {
  const { wardrobe, outfitInput } = outfitShapes(h)

  add(
    'loot_checkpoint',
    'Record loot baseline',
    'Record the current inventory as the baseline for future drop comparisons on request. Changes private tracking data only.',
    'data',
    { membershipId },
    (a) => h.getRecentLoot.run({ ...a, refresh: true }),
  )
  add(
    'preferences_update',
    'Update saved preferences',
    'Only on request, update or clear persistent build defaults, or save or delete a named outfit. No gear changes.',
    'data',
    {
      action: z.enum(['update', 'clear', 'save_outfit', 'delete_outfit']),
      values: h.setBuildPreferences.shape.values,
      outfit: outfitInput.optional(),
    },
    (a) => {
      if (a.action === 'save_outfit' || a.action === 'delete_outfit') {
        if (!a.outfit?.name || a.values) throw Error('Specify only a named outfit.')
        return h.fashionLoadout.run({ ...a.outfit, action: a.action === 'save_outfit' ? 'save' : 'delete' })
      }

      if (a.outfit) throw Error('Choose the outfit action explicitly.')
      return h.setBuildPreferences.run(a)
    },
  )
  add(
    'gear_move',
    'Move owned gear',
    'Move exact itemIds. Only equipped changes worn gear. Equipping includes necessary vault moves and replacement of equipped items on other characters. For inventory or vault supply one item.',
    'gear',
    {
      ...target,
      itemIds: h.equipGear.shape.itemIds,
      destination: z.enum(['inventory', 'vault', 'equipped']),
      preview: z.boolean().optional(),
    },
    (a) => {
      if (a.destination === 'equipped') return a.preview !== undefined ? h.equipBuild.run(a) : h.equipGear.run(a)
      if (a.itemIds.length !== 1 || a.preview !== undefined) throw Error('Transfers take exactly one item and do not support preview.')
      return h.transferGear.run({ ...a, itemId: a.itemIds[0], toVault: a.destination === 'vault' })
    },
  )
  add(
    'gear_configure',
    'Configure gear sockets',
    'Change specific mods, weapon perks, artifact perks, fragments or cosmetics. Defaults to preview. For a themed look repeat the exact outfit with its approval token. Free changes only.',
    'gear',
    {
      ...target,
      changes: h.setBuildSockets.shape.changes.optional(),
      preview: z.boolean().default(true),
      outfit: outfitInput.optional(),
      approval: wardrobe.approval,
    },
    (a) => {
      if (a.outfit) {
        if (a.changes || (!a.preview && !a.approval)) throw Error('Apply a previewed outfit with its approval and no separate changes.')
        return h.fashionLoadout.run({
          ...a.outfit,
          characterId: a.characterId,
          membershipId: a.membershipId,
          approval: a.approval,
          action: a.preview ? 'preview' : 'apply',
        })
      }

      return h.setBuildSockets.run(a)
    },
  )
  add(
    'loadout_save',
    'Save equipped gear',
    'Snapshot what is equipped now. Supply expected items and sockets when known. Explicit overwrite approval replaces the name, color and icon. Never use to bypass a blocked build.',
    'gear',
    h.saveLoadout.shape,
    h.saveLoadout.run,
  )
  add(
    'loadout_equip',
    'Recall a saved loadout',
    'Equip an existing in-game slot, including any necessary replacements on other characters.',
    'gear',
    h.equipLoadout.shape,
    h.equipLoadout.run,
  )
  add(
    'loadout_style',
    'Style a saved loadout',
    'Change only the name, icon or color of a saved slot. Defaults to preview and preserves unspecified fields.',
    'gear',
    h.customizeLoadout.shape,
    h.customizeLoadout.run,
  )
}
