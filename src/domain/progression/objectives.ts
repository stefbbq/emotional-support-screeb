import { type Component, type GearComponents, type GearProfile } from '../inventory/inventory.ts'

type RecordProgress = {
  state: number
  objectives?: Objective[]
  intervalObjectives?: Objective[]
}
type Records = {
  records: Record<string, RecordProgress>
}
type NodeProgress = {
  progressValue: number
  completionValue: number
}
type Objective = {
  objectiveHash: number
  progress?: number
  completionValue: number
  complete: boolean
  visible?: boolean
}
type Quest = {
  questHash: number
  stepHash: number
  stepObjectives: Objective[]
}
export type Milestone = {
  milestoneHash: number
  startDate?: string
  endDate?: string
  activities?: { activityHash: number; modifierHashes?: number[]; challenges?: { objective?: Objective }[] }[]
  rewards?: { entries?: { earned?: boolean; redeemed?: boolean }[] }[]
}
export type Profile = {
  profileCollectibles?: Component<{ collectibles: Record<string, { state: number }> }>
  characterCollectibles?: Component<Record<string, { collectibles: Record<string, { state: number }> }>>
  profile?: Component<{ currentGuardianRank?: number; renewedGuardianRank?: number }>
  profileRecords?: Component<Records>
  characterRecords?: Component<Record<string, Records>>
  profilePresentationNodes?: Component<{ nodes: Record<string, NodeProgress> }>
  characterProgressions?: Component<
    Record<
      string,
      {
        quests?: Quest[]
        milestones?: Record<string, Milestone>
        uninstancedItemObjectives?: Record<string, Objective[]>
      }
    >
  >
  itemComponents?: GearComponents & { objectives?: Component<Record<string, { objectives: Objective[] }>> }
} & GearProfile

export const fraction = (objectives: Objective[]) => {
  if (!objectives.length) return 0
  const values = objectives.map((o) => (o.complete ? 1 : o.completionValue > 0 ? Math.min(1, (o.progress ?? 0) / o.completionValue) : 0))

  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export const counts = (objectives: Objective[]) => {
  return objectives
    .filter((o) => o.visible !== false)
    .map((o) => ({
      progress: o.progress,
      target: o.completionValue,
      complete: o.complete,
      remaining: o.progress !== undefined && o.completionValue > 0 ? Math.max(0, o.completionValue - o.progress) : undefined,
    }))
}

export const activeSteps = (profile: Profile, args: { characterId: string }, prioritize = false) => {
  const progress = profile.characterProgressions?.data?.[args.characterId]
  const steps = new Map<number, { objectives: Objective[]; questHash?: number }>()

  for (const quest of progress?.quests ?? []) {
    steps.set(quest.stepHash, { objectives: quest.stepObjectives, questHash: quest.questHash })
  }

  for (const item of profile.characterInventories?.data?.[args.characterId]?.items ?? []) {
    const objectives =
      (item.itemInstanceId && profile.itemComponents?.objectives?.data?.[item.itemInstanceId]?.objectives) ||
      progress?.uninstancedItemObjectives?.[item.itemHash]

    if (objectives?.length && !steps.has(item.itemHash)) steps.set(item.itemHash, { objectives })
  }

  if (prioritize) {
    for (const [hash, objectives] of Object.entries(progress?.uninstancedItemObjectives ?? {})) {
      if (!steps.has(Number(hash))) steps.set(Number(hash), { objectives })
    }
  }

  return { steps, progress }
}
