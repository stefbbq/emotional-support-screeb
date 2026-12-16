import type { BungieClient } from './bungie.ts';
import { classes, itemDefinition, requireCharacter, type Component, type GearComponents, type GearProfile } from './inventory.ts';
import { prismaticProgress } from './prismatic.ts';

interface RecordProgress { state: number; objectives?: Objective[]; intervalObjectives?: Objective[] }
interface Records { records: Record<string, RecordProgress> }
interface NodeProgress { progressValue: number; completionValue: number }
interface Objective { objectiveHash: number; progress?: number; completionValue: number; complete: boolean; visible?: boolean }
interface Quest { questHash: number; stepHash: number; stepObjectives: Objective[] }
export interface Milestone { milestoneHash: number; startDate?: string; endDate?: string;
  activities?: { activityHash: number; modifierHashes?: number[]; challenges?: { objective?: Objective }[] }[];
  rewards?: { entries?: { earned?: boolean; redeemed?: boolean }[] }[] }
export interface Profile extends GearProfile {
  profileCollectibles?: Component<{ collectibles: Record<string, { state: number }> }>;
  characterCollectibles?: Component<Record<string, { collectibles: Record<string, { state: number }> }>>;
  profile?: Component<{ currentGuardianRank?: number; renewedGuardianRank?: number }>;
  profileRecords?: Component<Records>;
  characterRecords?: Component<Record<string, Records>>;
  profilePresentationNodes?: Component<{ nodes: Record<string, NodeProgress> }>;
  characterProgressions?: Component<Record<string, {
    quests?: Quest[];
    milestones?: Record<string, Milestone>;
    uninstancedItemObjectives?: Record<string, Objective[]>;
  }>>;
  itemComponents?: GearComponents & { objectives?: Component<Record<string, { objectives: Objective[] }>> };
}

function fraction(objectives: Objective[]) {
  if (!objectives.length) return 0;
  const values = objectives.map(o => o.complete ? 1 : o.completionValue > 0
    ? Math.min(1, (o.progress ?? 0) / o.completionValue) : 0);
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function counts(objectives: Objective[]) {
  return objectives.filter(o => o.visible !== false).map(o => ({
    progress: o.progress, target: o.completionValue, complete: o.complete,
    remaining: o.progress !== undefined && o.completionValue > 0 ? Math.max(0, o.completionValue - o.progress) : undefined,
  }));
}

export function activeSteps(profile: Profile, args: { characterId: string }, prioritize = false) {
  const progress = profile.characterProgressions?.data?.[args.characterId];
  const steps = new Map<number, { objectives: Objective[]; questHash?: number }>();
  for (const quest of progress?.quests ?? []) {
    steps.set(quest.stepHash, { objectives: quest.stepObjectives, questHash: quest.questHash });
  }
  for (const item of profile.characterInventories?.data?.[args.characterId]?.items ?? []) {
    const objectives = (item.itemInstanceId && profile.itemComponents?.objectives?.data?.[item.itemInstanceId]?.objectives) ||
      progress?.uninstancedItemObjectives?.[item.itemHash];
    if (objectives?.length && !steps.has(item.itemHash)) steps.set(item.itemHash, { objectives });
  }
  if (prioritize) {
    for (const [hash, objectives] of Object.entries(progress?.uninstancedItemObjectives ?? {})) {
      if (!steps.has(Number(hash))) steps.set(Number(hash), { objectives });
    }
  }
  return { steps, progress };
}

export async function questPage(client: BungieClient, profile: Profile,
  args: { characterId: string; offset: number; limit: number }, prioritize = false) {
  const { steps, progress } = activeSteps(profile,args,prioritize);
  const entries = [...steps].filter(([, step]) =>
    !prioritize || step.objectives?.some(o => o.visible !== false && !o.complete));
  if (prioritize) entries.sort(([, a], [, b]) => fraction(b.objectives) - fraction(a.objectives));
  const candidates = entries.slice(args.offset, args.offset + args.limit);
  const objectives = await Promise.all(candidates.map(async ([hash, step]) => {
    const definition = await client.definition(itemDefinition, hash);
    if (!step.questHash && definition && ![12, 15, 26].includes(definition.itemType ?? 0)) return null;
    const quest = step.questHash && !prioritize ? await client.definition(itemDefinition, step.questHash) : undefined;
    const sequence = definition?.setData?.itemList;
    const position = sequence?.findIndex(item => item.itemHash === hash) ?? -1;
    const reward = definition?.value?.itemValue?.find(item => item.itemHash && item.quantity);
    return { hash, quest: quest?.displayProperties?.name ?? definition?.setData?.questLineName,
      ...(prioritize && { rewardHash: reward?.itemHash, tier: definition?.inventory?.tierTypeName,
        questStep: position >= 0 ? { number: position + 1, total: sequence?.length } : undefined }),
      step: definition?.displayProperties?.name, description: definition?.displayProperties?.description,
      objectives: step.objectives ?? [] };
  }));
  return { objectives: objectives.filter(row => row !== null), progressionAvailable: Boolean(progress),
    nextOffset: args.offset + args.limit < entries.length ? args.offset + args.limit : null };
}

// DestinyRecordState is a bit mask. Completed records can still need a manual claim.
const redeemed = 1, rewardUnavailable = 2, incomplete = 4, obscured = 8, invisible = 16, unowned = 32;
const nodeDefinition = 'DestinyPresentationNodeDefinition';

interface RankTask {
  name: string;
  action: string;
  status: 'claim' | 'incomplete' | 'blocked';
  counts: ReturnType<typeof counts>;
  fraction: number;
}

export async function rankProgress(client: BungieClient, profile: Profile, characterId: string) {
  const info = profile.profile?.data;
  const current = info?.renewedGuardianRank || info?.currentGuardianRank;
  const remaining: RankTask[] = [];
  const base = { current, displayed: info?.currentGuardianRank, remaining };
  if (!current) return { ...base, status: 'unavailable' };
  if (current === 11) return { ...base, status: 'maximum' };
  const target = current + 1;
  const rank = await client.definition('DestinyGuardianRankDefinition', target);
  const rootHash = rank?.presentationNodeHash;
  const root = rootHash && await client.definition(nodeDefinition, rootHash);
  const summary = { ...base, target, name: rank?.displayProperties?.name };
  if (!root || !root.children || rank?.rankNumber !== target) return { ...summary, status: 'unavailable' };
  const counter = profile.profilePresentationNodes?.data?.nodes?.[rootHash];
  const groups = await Promise.all((root.children.presentationNodes ?? []).map(group =>
    client.definition(nodeDefinition, group.presentationNodeHash)));
  const hashes = new Set([root, ...groups].flatMap(group =>
    group?.children?.records?.map(record => record.recordHash) ?? []));
  let unknown = 0;
  let claimed = 0;
  const tasks = await Promise.all([...hashes].map(async (hash): Promise<RankTask | undefined> => {
    const record = profile.profileRecords?.data?.records?.[hash] ??
      profile.characterRecords?.data?.[characterId]?.records?.[hash];
    if (record?.state === undefined || record.state & (obscured | invisible)) {
      unknown++;
      return;
    }
    if (record.state & redeemed) {
      claimed++;
      return;
    }
    const display = (await client.definition('DestinyRecordDefinition', hash))?.displayProperties;
    if (!display?.name) {
      unknown++;
      return;
    }
    const objectives = record.objectives ?? [];
    const unfinished = Boolean(record.state & incomplete) || objectives.some(o => !o.complete);
    const blocked = Boolean(record.state & unowned) || (!unfinished && Boolean(record.state & rewardUnavailable));
    return { name: display.name, action: unfinished ? display.description ?? display.name : 'Check this objective in Journey.',
      status: blocked ? 'blocked' : unfinished ? 'incomplete' : 'claim',
      counts: counts(objectives), fraction: fraction(objectives) };
  }));
  for (const task of tasks) if (task) remaining.push(task);
  remaining.sort((a, b) => b.fraction - a.fraction);
  const partial = !hashes.size || unknown > 0 || groups.some(group => !group?.children || group.children.presentationNodes?.length) ||
    (counter && (counter.completionValue !== hashes.size || counter.progressValue < claimed));
  return { ...summary, completed: counter?.progressValue ?? claimed, required: counter?.completionValue ?? hashes.size,
    unresolved: unknown, status: partial ? 'partial' : remaining.length ? 'in_progress' : 'ready_to_rank_up' };
}

interface NextStepsInput {
  membershipId?: string;
  characterId?: string;
  className?: string;
  focus: 'overview' | 'rank' | 'unlocks' | 'aspects';
}

export async function nextSteps(client: BungieClient, args: NextStepsInput) {
  const membership = await client.membership(args.membershipId);
  const includeRank = args.focus === 'overview' || args.focus === 'rank';
  const includeQuests = args.focus === 'overview' || args.focus === 'unlocks';
  const components = [200];
  if (includeRank) components.push(100, 700, 900);
  if (args.focus !== 'rank') components.push(201, 205, 305);
  if (includeQuests) components.push(202, 301);
  const profile = await client.profile<Profile>(membership, components.sort((a, b) => a - b));
  const candidates = Object.values(profile.characters?.data ?? {})
    .filter(c => !args.className || classes[c.classType] === args.className)
    .sort((a, b) => Date.parse(b.dateLastPlayed) - Date.parse(a.dateLastPlayed));
  const character = args.characterId ? requireCharacter(profile, args.characterId) : candidates[0];
  if (!character || !candidates.includes(character)) throw new Error('No matching character on this Destiny membership.');
  const { characterId, classType, light } = character;
  const [rank, prismatic, quests] = await Promise.all([
    includeRank ? rankProgress(client, profile, characterId) : undefined,
    args.focus !== 'rank' ? prismaticProgress(client, profile, character, args.focus === 'aspects') : undefined,
    includeQuests ? questPage(client, profile, { characterId, offset: 0, limit: 12 }, true) : undefined,
  ]);

  const actions: Array<{ priority: number; action: string; reason: string }> = [];
  if (rank?.status === 'ready_to_rank_up') {
    actions.push({ priority: 110, action: 'Open Journey and follow the rank-up prompt.', reason: 'All rank objectives are claimed.' });
  }
  for (const task of rank?.remaining ?? []) {
    if (task.status === 'blocked') continue;
    const claim = task.status === 'claim';
    actions.push({ priority: claim ? 100 : 60 + 30 * task.fraction,
      action: claim ? 'Claim ' + task.name + ' in Journey.' : task.action,
      reason: 'Guardian Rank · ' + task.name });
  }
  for (const reward of prismatic?.rewards ?? []) {
    if (reward.status !== 'locked') continue;
    actions.push({ priority: reward.kind === 'aspect' ? 74 : 65,
      action: reward.adventure, reason: 'Unlock ' + reward.name + ' for Prismatic ' + classes[classType] });
  }
  const steps = (quests?.objectives ?? []).filter(step => step.step && step.description);
  if (args.focus === 'unlocks') {
    const value = (step: typeof steps[number]) => Number(Boolean(step.rewardHash)) + Number(step.tier === 'Exotic');
    steps.sort((a, b) => value(b) - value(a));
  }
  const activeQuests = await Promise.all(steps.slice(0, 6).map(async step => {
    const reward = step.rewardHash && (await client.definition(itemDefinition, step.rewardHash))?.displayProperties?.name;
    const objectives = step.objectives.filter(o => o.visible !== false);
    return { quest: step.quest, step: step.step, action: step.description!, questStep: step.questStep,
      tier: step.tier, reward, counts: counts(objectives) };
  }));
  for (const [index, quest] of activeQuests.entries()) {
    if (args.focus === 'unlocks' && !quest.reward && quest.tier !== 'Exotic') continue;
    const priority = 45 + 19 * fraction(steps[index].objectives.filter(o => o.visible !== false));
    actions.push({ priority, action: quest.action, reason: quest.reward || quest.quest || quest.step! });
  }
  return {
    character: { characterId, className: classes[classType], power: light },
    recommendations: actions.sort((a, b) => b.priority - a.priority).slice(0, 3).map(({ action, reason }) => ({ action, reason })),
    guardianRank: rank, prismatic,
    quests: quests && { active: activeQuests, progressionAvailable: quests.progressionAvailable,
      unresolved: quests.objectives.filter(step => !step.step).length,
      more: quests.nextOffset !== null || steps.length > 6 },
  };
}
