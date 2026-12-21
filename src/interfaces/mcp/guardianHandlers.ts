// Reads of the account, its characters, worn gear and saved loadout slots.
import { z } from 'zod'

import { EMPTY_PLUG_HASH } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import { handler } from './catalog.ts'
import type { ToolContext } from './tools.ts'
import type { BungieClient } from '../../domain/game.ts'
import { checkEquipped } from '../../application/execution/save.ts'
import {
  type GearProfile,
  type Item,
  classes,
  gearSlots,
  inventoryComponents,
  itemDefinition,
  occupied,
  requireCharacter,
  usableId,
} from '../../domain/inventory/inventory.ts'
import { cosmetic } from '../../domain/inventory/fashion.ts'
import { inventory } from '../../application/planning/search.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import { observation } from '../../application/execution/equipment.ts'
import { characterId, expectedBuild, membershipId, page, slotName, slotNumber } from './schemas.ts'
import { describeStyle, elementPosition, presetMenu } from '../../application/execution/loadouts.ts'
import { type Profile } from '../../application/progression/progress.ts'
import { toolResult } from './result.ts'

const describeItem = async (client: BungieClient, item: Item, location: string) => {
  const definition = await client.definition(itemDefinition, item.itemHash)

  return {
    name: definition?.displayProperties?.name,
    type: definition?.itemTypeDisplayName,
    itemHash: item.itemHash,
    itemId: item.itemInstanceId,
    slot: gearSlots[definition?.inventory?.bucketTypeHash ?? item.bucketHash],
    location,
  }
}

export const registerGuardian = (client: BungieClient, state: ToolContext, browse: BungieClient) => {
  const respond = <T>(run: () => Promise<T>) => toolResult(run)

  const getAccount = handler({}, () =>
    respond(async () => {
      const account = await client.account()

      return {
        bungieName: account.bungieNetUser.displayName,
        primaryMembershipId: account.primaryMembershipId,
        memberships: account.destinyMemberships.map(({ membershipId, membershipType, displayName }) => ({
          membershipId,
          membershipType,
          displayName,
        })),
      }
    }),
  )

  const getCharacters = handler({ membershipId }, ({ membershipId }) =>
    respond(async () => {
      const profile = await client.profile<Profile>(await client.membership(membershipId), [Component.Characters])

      return Object.values(profile.characters?.data ?? {}).map(({ characterId, classType, light, dateLastPlayed }) => ({
        characterId,
        classType,
        className: classes[classType],
        light,
        dateLastPlayed,
      }))
    }),
  )

  const getGear = handler(
    {
      membershipId,
      characterId: characterId.optional(),
      location: z.enum(['equipped', 'inventory', 'vault']).default('equipped'),
      slot: slotName.optional(),
      ...page,
    },
    (args) =>
      respond(async () => {
        const reader = args.location === 'equipped' ? client : browse

        const component = {
          vault: Component.ProfileInventories,
          inventory: Component.CharacterInventories,
          equipped: Component.CharacterEquipment,
        }[args.location]

        const profile = await reader.profile<Profile>(
          await client.membership(args.membershipId),
          args.location === 'vault' && args.slot ? inventoryComponents : [Component.Characters, component],
          'observe',
        )

        if (args.characterId) requireCharacter(profile, args.characterId)

        if (args.location === 'vault' && args.slot) {
          const { rows, coverage } = await inventory(client, profile, { slot: args.slot, location: 'vault' })

          return {
            ...coverage,
            items: rows.slice(args.offset, args.offset + args.limit),
            nextOffset: args.offset + args.limit < rows.length ? args.offset + args.limit : null,
          }
        }

        const charData = args.location === 'equipped' ? profile.characterEquipment?.data : profile.characterInventories?.data

        if (args.location !== 'vault' && !args.characterId) throw new Error('A character ID is required for this location.')
        const items = args.location === 'vault' ? profile.profileInventory?.data?.items : charData?.[args.characterId!]?.items

        if (!items) throw new Error('Bungie did not return the requested inventory.')

        const candidates = items.filter(
          (item) => usableId(item.itemInstanceId) && (args.location === 'vault' || !args.slot || gearSlots[item.bucketHash] === args.slot),
        )

        const rows = await Promise.all(
          candidates.slice(args.offset, args.offset + args.limit).map((item) => describeItem(client, item, args.location)),
        )

        return {
          profileMintedAt: profile.responseMintedTimestamp,
          ...(args.location === 'equipped' && { observed: observation(profile, args.characterId!) }),
          items: args.slot ? rows.filter((row) => row.slot === args.slot) : rows,
          nextOffset: args.offset + args.limit < candidates.length ? args.offset + args.limit : null,
        }
      }),
  )

  const verifyBuild = handler({ membershipId, characterId, expected: expectedBuild }, (args) =>
    respond(async () => {
      const membership = await client.membership(args.membershipId)
      const profile = await client.profile<GearProfile>(membership, [Component.Characters, Component.CharacterEquipment])

      return checkEquipped(client, membership, profile, args.characterId, args.expected)
    }),
  )

  const getLoadouts = handler(
    { membershipId, characterId, layout: z.enum(['elementRows']).optional(), inspectSlot: slotNumber.optional() },
    (args) =>
      respond(async () => {
        const member = await client.membership(args.membershipId)
        const profile = await client.profile<Profile>(member, [Component.Characters, Component.CharacterLoadouts])

        requireCharacter(profile, args.characterId)
        const slots = profile.characterLoadouts?.data?.[args.characterId]?.loadouts

        if (!slots) throw new Error('Bungie did not return loadout slots for this character.')

        const reserved = ((await state.recentPlans?.()) ?? []).filter(
          (op) =>
            op.membershipId === member.membershipId &&
            op.selection.characterId === args.characterId &&
            op.writes.save &&
            op.expiresAt > Date.now(),
        )

        return Promise.all(
          slots.map(async (slot, index) => ({
            slot: index + 1,
            empty: !occupied(slot),
            position: args.layout === 'elementRows' ? elementPosition(index + 1) : undefined,
            reserved: !occupied(slot) && reserved.some((op) => op.selection.slot === index + 1),
            profileMintedAt: profile.responseMintedTimestamp,
            appearance: occupied(slot) ? describeStyle(slot) : undefined,
            ...(occupied(slot) &&
              describeStyle(slot).name === 'Alpha' &&
              describeStyle(slot).icon === 'Prismatic' && {
                styleNote:
                  'Saved as Alpha with a Prismatic icon. Offer to adjust the slot style for the name only. Do not replace the saved gear.',
              }),
            nameHash: slot.nameHash,
            name: occupied(slot) ? (await client.definition('DestinyLoadoutNameDefinition', slot.nameHash))?.name : undefined,
            itemIds: slot.items.map((item) => item.itemInstanceId).filter(usableId),
            savedSockets:
              args.inspectSlot === index + 1
                ? slot.items
                    .filter((i) => usableId(i.itemInstanceId))
                    .map((i) => ({
                      itemId: i.itemInstanceId,
                      reported: !!i.plugItemHashes?.length,
                      plugs: i.plugItemHashes
                        ?.filter((h) => h > 0 && h !== EMPTY_PLUG_HASH)
                        .map((hash) => {
                          const look = cosmetic(hash),
                            other = catalogPlug(hash)

                          return look ?? { hash, name: other?.name, kind: other?.type || other?.category }
                        }),
                    }))
                : undefined,
          })),
        )
      }),
  )

  const getLoadoutPresets = handler({}, () => respond(async () => presetMenu(await client.loadoutPresets())))

  return {
    getAccount,
    getCharacters,
    getGear,
    verifyBuild,
    getLoadouts,
    getLoadoutPresets,
  }
}
