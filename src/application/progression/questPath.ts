// Finds a quest and lays out the steps left on it.
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { itemDefinition } from '../../domain/inventory/inventory.ts'
import { type Profile, activeSteps, counts, questPage } from './progress.ts'
import { indexVersion, questIndex as quests } from '../../domain/progression/indexes.ts'
import { type Page, character } from './journey.ts'
import { page } from '../../shared/paging.ts'
import { matches } from '../../shared/text.ts'

export const QUEST_SEARCH_LIMIT = 15

export const questPath = async (client: BungieClient, member: Membership, args: Page & { hash?: number }) => {
  const profile = await client.profile<Profile>(member, [
    Component.Characters,
    Component.CharacterInventories,
    Component.CharacterProgressions,
    Component.ItemObjectives,
  ])

  const characterId = character(profile, args)

  if (!args.hash && !args.query) return { characterId, ...(await questPage(client, profile, { ...args, characterId })) }
  const { steps: active } = activeSteps(profile, { characterId })
  const version = await client.catalogVersion()

  const lines = Object.entries(version ? quests : {}).filter(([key, [name, hashes]]) =>
    args.hash ? hashes.includes(args.hash) || Number(key) === args.hash : matches(name, args.query),
  )

  const live = lines.filter(([, [, hashes]]) => hashes.some((h) => active.has(h)))
  let direct = args.hash && [...active].find(([h, q]) => h === args.hash || q.questHash === args.hash)?.[0]

  if (!lines.length && args.query && !args.hash) {
    const known = await questPage(client, profile, { characterId, offset: 0, limit: QUEST_SEARCH_LIMIT })
    const found = known.objectives.filter((q) => matches(q.quest || '', args.query) || matches(q.step || '', args.query))

    if (found.length > 1) return { characterId, chooseByHash: page(found, args) }
    direct = found[0]?.hash
  }

  if (!direct && lines.length > 1 && live.length !== 1) {
    const candidates = lines.map(([key, [name, hashes]]) => ({ name, hash: Number(key), active: hashes.some((h) => active.has(h)) }))

    return { characterId, chooseByHash: page(candidates, args) }
  }

  const line = (live[0] ?? lines[0])?.[1]
  const current = direct ?? line?.[1].find((h) => active.has(h))
  const hash = current ?? line?.[1][0] ?? args.hash

  if (!hash) return { characterId, unavailable: 'No matching quest line. Use the active quest step hash.' }
  const definition = await client.definition(itemDefinition, hash)

  if (!definition && !line) return { characterId, unavailable: 'No definition for this quest step.' }
  const sequence = definition?.setData?.itemList?.length ? definition.setData.itemList.map((i) => i.itemHash) : (line?.[1] ?? [hash])
  const at = current ? sequence.indexOf(current) : -1
  const result = page(sequence, args)

  const steps = await Promise.all(
    result.items.map(async (h, i) => {
      const d = await client.definition(itemDefinition, h)
      const n = i + args.offset

      return {
        number: n + 1,
        hash: h,
        name: d?.displayProperties?.name,
        action: d?.displayProperties?.description,
        status: at < 0 ? 'unknown' : n === at ? 'current' : n < at ? 'earlier' : 'later',
        counts: n === at && current ? counts(active.get(current)?.objectives ?? []) : undefined,
        rewardHashes: d?.value?.itemValue?.map((r) => r.itemHash),
      }
    }),
  )

  return {
    characterId,
    catalogStale: !!version && version !== indexVersion,
    name: definition?.setData?.questLineName ?? line?.[0],
    steps,
    total: sequence.length,
    nextOffset: result.nextOffset,
    currentStep: at >= 0 ? at + 1 : null,
    remainingIncludingCurrent: at >= 0 ? sequence.length - at : null,
    coverage:
      'Ordered quest steps only. Earlier steps are prerequisites in this sequence. External unlock conditions and availability are unverified.',
  }
}
