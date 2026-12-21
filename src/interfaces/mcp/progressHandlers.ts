// Progression reads: next steps, quests, the weekly rotation and the collection and triumph journals.
import { z } from 'zod'

import limits from './limits.json' with { type: 'json' }
import { Component } from '../../domain/components.ts'
import { handler } from './catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import { requireCharacter } from '../../domain/inventory/inventory.ts'
import { characterId, hash, journalPage, membershipId, page, textFilter } from './schemas.ts'
import { type Milestone, type Profile, nextSteps, questPage } from '../../application/progression/progress.ts'
import { readJournal } from '../../application/progression/journey.ts'
import { questPath } from '../../application/progression/questPath.ts'
import { weekly } from '../../application/progression/weekly.ts'
import { demoJournal } from '../../infrastructure/bungie/reviewData.ts'
import { toolResult } from './result.ts'

const MILESTONE_ACTIVITIES = 2

export const registerProgress = (client: BungieClient, review: boolean) => {
  const respond = <T>(run: () => Promise<T>) => toolResult(run)
  const sample = review ? demoJournal : undefined

  const getNextSteps = handler(
    {
      membershipId,
      characterId: characterId.optional(),
      className: z.enum(['Warlock', 'Hunter', 'Titan']).optional(),
      focus: z.enum(['overview', 'rank', 'unlocks', 'aspects']).default('overview'),
    },
    (args) => respond(() => nextSteps(client, args)),
  )

  const getProgress = handler({ membershipId, characterId, ...page }, (args) =>
    respond(async () => {
      const profile = await client.profile<Profile>(await client.membership(args.membershipId), [
        Component.Characters,
        Component.CharacterInventories,
        Component.CharacterProgressions,
        Component.ItemObjectives,
      ])

      requireCharacter(profile, args.characterId)
      return questPage(client, profile, args)
    }),
  )

  const getRotation = handler(page, (args) =>
    respond(async () => {
      const data = await client.request<Record<string, Milestone>>('/Destiny2/Milestones/', undefined, false)
      const milestones = Object.values(data)

      const results = await Promise.all(
        milestones.slice(args.offset, args.offset + args.limit).map(async (milestone) => {
          const definition = await client.definition('DestinyMilestoneDefinition', milestone.milestoneHash)

          const activities = await Promise.all(
            (milestone.activities ?? []).slice(0, MILESTONE_ACTIVITIES).map(async ({ activityHash }) => {
              const activity = await client.definition('DestinyActivityDefinition', activityHash)

              return { hash: activityHash, name: activity?.displayProperties?.name, power: activity?.activityLightLevel }
            }),
          )

          return {
            milestoneHash: milestone.milestoneHash,
            startDate: milestone.startDate,
            endDate: milestone.endDate,
            name: definition?.displayProperties?.name,
            activities,
          }
        }),
      )

      return { milestones: results, nextOffset: args.offset + args.limit < milestones.length ? args.offset + args.limit : null }
    }),
  )

  const getCollectionProgress = handler(
    {
      ...journalPage,
      kind: z.enum(['collection', 'catalyst', 'pattern']).default('collection'),
      query: textFilter,
      type: textFilter,
      rarity: textFilter,
      includeCompleted: z.boolean().default(false),
    },
    (args) => respond(async () => readJournal(client, await client.membership(args.membershipId), args, sample)),
  )

  const getTriumphProgress = handler(
    {
      ...journalPage,
      kind: z.enum(['title', 'triumph', 'seasonal']).default('title'),
      query: textFilter,
      expiringOnly: z.boolean().default(false).describe('Filter on expiration text. Defaults to triumphs when enabled.'),
      includeCompleted: z.boolean().default(false),
    },
    (args) => respond(async () => readJournal(client, await client.membership(args.membershipId), args, sample)),
  )

  const getQuestPath = handler({ ...journalPage, hash: hash.optional(), query: textFilter }, (args) =>
    respond(async () => questPath(client, await client.membership(args.membershipId), args)),
  )

  const getWeeklyOpportunities = handler(
    { ...journalPage, limit: z.number().int().min(1).max(limits.weekly).default(limits.weekly) },
    (args) => respond(async () => weekly(client, await client.membership(args.membershipId), args, sample)),
  )

  return {
    getNextSteps,
    getProgress,
    getRotation,
    getCollectionProgress,
    getTriumphProgress,
    getQuestPath,
    getWeeklyOpportunities,
  }
}
