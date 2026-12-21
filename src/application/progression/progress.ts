import { ItemType, MAX_GUARDIAN_RANK, RecordState } from '../../domain/enums.ts'
import scoring from '../../domain/scoring.json' with { type: 'json' }
import { Component } from '../../domain/components.ts'
import type { BungieClient } from '../../domain/game.ts'
import { classes, itemDefinition, requireCharacter } from '../../domain/inventory/inventory.ts'
import { prismaticProgress } from './prismatic.ts'
import { type Profile, activeSteps, counts, fraction } from '../../domain/progression/objectives.ts'
import { nextOffset, pageOf } from '../../shared/paging.ts'

const worth = scoring.nextSteps

export const PRIORITY_QUESTS = 12
const MAX_ACTIVE_QUESTS = 6
const MAX_RECOMMENDATIONS = 3
const questTypes: readonly number[] = [ItemType.QuestStep, ItemType.Quest, ItemType.Bounty]
const nodeDefinition = 'DestinyPresentationNodeDefinition'

export * from '../../domain/progression/objectives.ts'

export const questPage = async (
  client: BungieClient,
  profile: Profile,
  args: { characterId: string; offset: number; limit: number },
  prioritize = false,
) => {
  const { steps, progress } = activeSteps(profile, args, prioritize)
  const entries = [...steps].filter(([, step]) => !prioritize || step.objectives?.some((o) => o.visible !== false && !o.complete))

  if (prioritize) entries.sort(([, a], [, b]) => fraction(b.objectives) - fraction(a.objectives))
  const candidates = pageOf(entries, args)

  const objectives = await Promise.all(
    candidates.map(async ([hash, step]) => {
      const definition = await client.definition(itemDefinition, hash)

      if (!step.questHash && definition && !questTypes.includes(definition.itemType ?? 0)) return null
      const quest = step.questHash && !prioritize ? await client.definition(itemDefinition, step.questHash) : undefined
      const sequence = definition?.setData?.itemList
      const position = sequence?.findIndex((item) => item.itemHash === hash) ?? -1
      const reward = definition?.value?.itemValue?.find((item) => item.itemHash && item.quantity)

      return {
        hash,
        quest: quest?.displayProperties?.name ?? definition?.setData?.questLineName,
        ...(prioritize && {
          rewardHash: reward?.itemHash,
          tier: definition?.inventory?.tierTypeName,
          questStep: position >= 0 ? { number: position + 1, total: sequence?.length } : undefined,
        }),
        step: definition?.displayProperties?.name,
        description: definition?.displayProperties?.description,
        objectives: step.objectives ?? [],
      }
    }),
  )

  return {
    objectives: objectives.filter((row) => row !== null),
    progressionAvailable: Boolean(progress),
    nextOffset: nextOffset(entries.length, args),
  }
}

type RankTask = {
  name: string
  action: string
  status: 'claim' | 'incomplete' | 'blocked'
  counts: ReturnType<typeof counts>
  fraction: number
}

export const rankProgress = async (client: BungieClient, profile: Profile, characterId: string) => {
  const info = profile.profile?.data
  const current = info?.renewedGuardianRank || info?.currentGuardianRank
  const remaining: RankTask[] = []
  const base = { current, displayed: info?.currentGuardianRank, remaining }

  if (!current) return { ...base, status: 'unavailable' }
  if (current === MAX_GUARDIAN_RANK) return { ...base, status: 'maximum' }
  const target = current + 1
  const rank = await client.definition('DestinyGuardianRankDefinition', target)
  const rootHash = rank?.presentationNodeHash
  const root = rootHash && (await client.definition(nodeDefinition, rootHash))
  const summary = { ...base, target, name: rank?.displayProperties?.name }

  if (!root || !root.children || rank?.rankNumber !== target) return { ...summary, status: 'unavailable' }
  const counter = profile.profilePresentationNodes?.data?.nodes?.[rootHash]

  const groups = await Promise.all(
    (root.children.presentationNodes ?? []).map((group) => client.definition(nodeDefinition, group.presentationNodeHash)),
  )

  const hashes = new Set([root, ...groups].flatMap((group) => group?.children?.records?.map((record) => record.recordHash) ?? []))
  let unknown = 0
  let claimed = 0

  const tasks = await Promise.all(
    [...hashes].map(async (hash): Promise<RankTask | undefined> => {
      const record = profile.profileRecords?.data?.records?.[hash] ?? profile.characterRecords?.data?.[characterId]?.records?.[hash]

      if (record?.state === undefined || record.state & (RecordState.Obscured | RecordState.Invisible)) {
        unknown++
        return
      }

      if (record.state & RecordState.Redeemed) {
        claimed++
        return
      }

      const display = (await client.definition('DestinyRecordDefinition', hash))?.displayProperties

      if (!display?.name) {
        unknown++
        return
      }

      const objectives = record.objectives ?? []
      const unfinished = Boolean(record.state & RecordState.Incomplete) || objectives.some((o) => !o.complete)
      const blocked = Boolean(record.state & RecordState.Unowned) || (!unfinished && Boolean(record.state & RecordState.RewardUnavailable))

      return {
        name: display.name,
        action: unfinished ? (display.description ?? display.name) : 'Check this objective in Journey.',
        status: blocked ? 'blocked' : unfinished ? 'incomplete' : 'claim',
        counts: counts(objectives),
        fraction: fraction(objectives),
      }
    }),
  )

  for (const task of tasks) if (task) remaining.push(task)
  remaining.sort((a, b) => b.fraction - a.fraction)

  const partial =
    !hashes.size ||
    unknown > 0 ||
    groups.some((group) => !group?.children || group.children.presentationNodes?.length) ||
    (counter && (counter.completionValue !== hashes.size || counter.progressValue < claimed))

  return {
    ...summary,
    completed: counter?.progressValue ?? claimed,
    required: counter?.completionValue ?? hashes.size,
    unresolved: unknown,
    status: partial ? 'partial' : remaining.length ? 'in_progress' : 'ready_to_rank_up',
  }
}

type NextStepsInput = {
  membershipId?: string
  characterId?: string
  className?: string
  focus: 'overview' | 'rank' | 'unlocks' | 'aspects'
}

export const nextSteps = async (client: BungieClient, args: NextStepsInput) => {
  const membership = await client.membership(args.membershipId)
  const includeRank = args.focus === 'overview' || args.focus === 'rank'
  const includeQuests = args.focus === 'overview' || args.focus === 'unlocks'
  const components: number[] = [Component.Characters]

  if (includeRank) components.push(Component.Profiles, Component.PresentationNodes, Component.Records)
  if (args.focus !== 'rank') components.push(Component.CharacterInventories, Component.CharacterEquipment, Component.ItemSockets)
  if (includeQuests) components.push(Component.CharacterProgressions, Component.ItemObjectives)

  const profile = await client.profile<Profile>(
    membership,
    components.sort((a, b) => a - b),
  )

  // Not journey.ts's character(): this one needs the whole character and its own refusal text.
  const candidates = Object.values(profile.characters?.data ?? {})
    .filter((c) => !args.className || classes[c.classType] === args.className)
    .sort((a, b) => Date.parse(b.dateLastPlayed) - Date.parse(a.dateLastPlayed))

  const character = args.characterId ? requireCharacter(profile, args.characterId) : candidates[0]

  if (!character || !candidates.includes(character)) throw new Error('No matching character on this Destiny membership.')
  const { characterId, classType, light } = character

  const [rank, prismatic, quests] = await Promise.all([
    includeRank ? rankProgress(client, profile, characterId) : undefined,
    args.focus !== 'rank' ? prismaticProgress(client, profile, character, args.focus === 'aspects') : undefined,
    includeQuests ? questPage(client, profile, { characterId, offset: 0, limit: PRIORITY_QUESTS }, true) : undefined,
  ])

  const actions: Array<{ priority: number; action: string; reason: string }> = []

  if (rank?.status === 'ready_to_rank_up') {
    actions.push({
      priority: worth.rankUp,
      action: 'Open Journey and follow the rank-up prompt.',
      reason: 'All rank objectives are claimed.',
    })
  }

  for (const task of rank?.remaining ?? []) {
    if (task.status === 'blocked') continue
    const claim = task.status === 'claim'

    actions.push({
      priority: claim ? worth.claim : worth.rankTask + worth.rankTaskProgress * task.fraction,
      action: claim ? `Claim ${task.name} in Journey.` : task.action,
      reason: `Guardian Rank · ${task.name}`,
    })
  }

  for (const reward of prismatic?.rewards ?? []) {
    if (reward.status !== 'locked') continue
    actions.push({
      priority: reward.kind === 'aspect' ? worth.aspect : worth.unlock,
      action: reward.adventure,
      reason: `Unlock ${reward.name} for Prismatic ${classes[classType]}`,
    })
  }

  const steps = (quests?.objectives ?? []).filter((step) => step.step && step.description)

  if (args.focus === 'unlocks') {
    const value = (step: (typeof steps)[number]) => Number(Boolean(step.rewardHash)) + Number(step.tier === 'Exotic')

    steps.sort((a, b) => value(b) - value(a))
  }

  const activeQuests = await Promise.all(
    steps.slice(0, MAX_ACTIVE_QUESTS).map(async (step) => {
      const reward = step.rewardHash && (await client.definition(itemDefinition, step.rewardHash))?.displayProperties?.name
      const objectives = step.objectives.filter((o) => o.visible !== false)

      return {
        quest: step.quest,
        step: step.step,
        action: step.description!,
        questStep: step.questStep,
        tier: step.tier,
        reward,
        counts: counts(objectives),
      }
    }),
  )

  for (const [index, quest] of activeQuests.entries()) {
    if (args.focus === 'unlocks' && !quest.reward && quest.tier !== 'Exotic') continue
    const priority = worth.quest + worth.questProgress * fraction(steps[index].objectives.filter((o) => o.visible !== false))

    actions.push({ priority, action: quest.action, reason: quest.reward || quest.quest || quest.step! })
  }

  return {
    character: { characterId, className: classes[classType], power: light },
    recommendations: actions
      .sort((a, b) => b.priority - a.priority)
      .slice(0, MAX_RECOMMENDATIONS)
      .map(({ action, reason }) => ({ action, reason })),
    guardianRank: rank,
    prismatic,
    quests: quests && {
      active: activeQuests,
      progressionAvailable: quests.progressionAvailable,
      unresolved: quests.objectives.filter((step) => !step.step).length,
      more: quests.nextOffset !== null || steps.length > MAX_ACTIVE_QUESTS,
    },
  }
}
