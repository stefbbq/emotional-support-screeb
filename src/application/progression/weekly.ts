// What is worth doing before the weekly reset: expiring seasonal work and milestone rewards.
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type Milestone, PRIORITY_QUESTS, type Profile, counts, questPage, rankProgress } from './progress.ts'
import { type Catalog, indexVersion } from '../../domain/progression/indexes.ts'
import { type Page, character, journal } from './journey.ts'
import { page } from '../../shared/paging.ts'
import { matches } from '../../shared/text.ts'

export const WEEKLY_SEASONAL_LIMIT = 6

export const MAX_ACTIVITY_CHOICES = 3

export const MIN_OVERLAP_NAME = 5

export const urgency = ['claim', 'incomplete', 'unknown']

export const weekly = async (client: BungieClient, member: Membership, args: Page, sample?: Catalog) => {
  const [profile, rotation, version] = await Promise.all([
    client.profile<Profile>(member, [
      Component.Profiles,
      Component.Characters,
      Component.CharacterInventories,
      Component.CharacterProgressions,
      Component.ItemObjectives,
      Component.PresentationNodes,
      Component.Records,
    ]),
    client.request<Record<string, Milestone>>('/Destiny2/Milestones/', undefined, false).catch(() => undefined),
    client.catalogVersion(),
  ])

  const characterId = character(profile, args)
  const personal = profile.characterProgressions?.data?.[characterId]?.milestones

  const [rank, quests] = await Promise.all([
    rankProgress(client, profile, characterId),
    questPage(client, profile, { characterId, offset: 0, limit: PRIORITY_QUESTS }, true),
  ])

  const seasonal = journal(profile, { ...args, characterId, kind: 'seasonal', offset: 0, limit: WEEKLY_SEASONAL_LIMIT }, sample)

  const goals = [
    ...rank.remaining.filter((r) => r.status === 'incomplete').map((r) => ({ name: r.name, text: r.action })),
    ...quests.objectives.map((q) => ({ name: q.quest || q.step, text: q.description })),
  ]

  const all = [...new Set([...Object.keys(personal ?? {}), ...Object.keys(rotation ?? {})])]
    .map((k) => {
      const own = personal?.[k],
        shared = rotation?.[k]

      const endDate = own?.endDate || shared?.endDate
      const activities = own?.activities?.length ? own.activities : (shared?.activities ?? [])
      const goals = (own?.activities ?? []).flatMap((a) => a.challenges?.flatMap((c) => (c.objective ? [c.objective] : [])) ?? [])
      const rewards = own?.rewards?.flatMap((r) => r.entries ?? []) ?? []

      const status = rewards.some((r) => r.earned && !r.redeemed)
        ? 'claim'
        : goals.some((o) => !o.complete)
          ? 'incomplete'
          : goals.length
            ? 'objectives_complete'
            : 'unknown'

      return { hash: Number(k), endDate, activities, personal: !!own, status, objectives: counts(goals) }
    })
    .filter((a) => !a.endDate || !(Date.parse(a.endDate) <= Date.now()))

  const priority = (s: string) => (urgency.includes(s) ? urgency.indexOf(s) : urgency.length)

  all.sort(
    (a, b) =>
      priority(a.status) - priority(b.status) ||
      Number(b.personal) - Number(a.personal) ||
      (a.endDate || 'z').localeCompare(b.endDate || 'z'),
  )
  const result = page(all, args)

  const items = await Promise.all(
    result.items.map(async ({ activities, ...m }) => {
      const name = (await client.definition('DestinyMilestoneDefinition', m.hash))?.displayProperties?.name

      const choices = await Promise.all(
        activities.slice(0, MAX_ACTIVITY_CHOICES).map(async (a) => {
          const def = await client.definition('DestinyActivityDefinition', a.activityHash)

          return { hash: a.activityHash, name: def?.displayProperties?.name, power: def?.activityLightLevel, modifiers: a.modifierHashes }
        }),
      )

      const names = [name, ...choices.map((c) => c.name)]
        .flatMap((n) => n?.split(/[:(]/)[0]?.trim() || [])
        .filter((n) => n.length >= MIN_OVERLAP_NAME)

      const possibleOverlap = goals.filter((g) => names.some((n) => matches(g.text || '', n))).map((g) => g.name)

      return { ...m, name, activities: choices, otherActivities: Math.max(0, activities.length - choices.length), possibleOverlap }
    }),
  )

  return {
    characterId,
    asOf: profile.responseMintedTimestamp,
    publicAvailable: !!rotation,
    personalAvailable: !!personal,
    catalogStale: !!version && version !== indexVersion,
    ...result,
    items,
    seasonal,
    rankClaims: rank.remaining.filter((r) => r.status === 'claim').map((r) => r.name),
    moreQuests: quests.nextOffset !== null,
    limitations:
      'Bungie milestones can have different reset periods. Dates are reported deadlines. Overlap is a name match against rank and sampled quests, not guaranteed credit.',
  }
}
