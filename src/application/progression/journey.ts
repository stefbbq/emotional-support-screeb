import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { classes, itemDefinition, requireCharacter } from '../../domain/inventory/inventory.ts'
import { type Milestone, type Profile, activeSteps, counts, questPage, rankProgress } from './progress.ts'
import { type Catalog, type Entry, journeyIndex as catalog, indexVersion, questIndex as quests } from '../../domain/progression/indexes.ts'
export type { Catalog }

type Page = { characterId?: string; className?: string; query?: string; offset: number; limit: number }
const matches = (s: string, q?: string) => !q || s.toLowerCase().replaceAll('’', "'").includes(q.toLowerCase().replaceAll('’', "'"))
function page<T>(rows: T[], p: Page) {
  return {
    total: rows.length,
    items: rows.slice(p.offset, p.offset + p.limit),
    nextOffset: p.offset + p.limit < rows.length ? p.offset + p.limit : null,
  }
}
function character(profile: Profile, args: Page) {
  const selected = args.characterId
    ? requireCharacter(profile, args.characterId)
    : Object.values(profile.characters?.data ?? {})
        .filter((c) => !args.className || classes[c.classType] === args.className)
        .sort((a, b) => b.dateLastPlayed.localeCompare(a.dateLastPlayed))[0]
  if (!selected || (args.className && classes[selected.classType] !== args.className)) throw Error('No matching character.')
  return selected.characterId
}

type Kind = 'title' | 'triumph' | 'seasonal' | 'catalyst' | 'pattern' | 'collection'
type Filter = Page & { kind: Kind; includeCompleted?: boolean; expiringOnly?: boolean; rarity?: string; type?: string }
export function journal(profile: Profile, args: Filter, data = catalog) {
  const characterId = character(profile, args)
  const account = profile.profileRecords?.data?.records
  const personal = profile.characterRecords?.data?.[characterId]?.records
  let unknown = 0,
    hidden = 0,
    tracked = 0,
    completed = 0
  const record = (key: string, entry: Entry) => {
    const [name, kind, description, scope, expiration, source, group] = entry
    const result = (scope === 1 ? personal : account)?.[key]
    if (result?.state === undefined) {
      unknown++
      return
    }
    const { state } = result
    if (state & 16 || (state & 8 && kind !== 'catalyst')) {
      hidden++
      return
    }
    const status =
      state & 1
        ? 'claimed'
        : state & 32
          ? 'unowned'
          : state & 8
            ? 'obscured'
            : state & 4
              ? 'incomplete'
              : state & 2
                ? 'unavailable'
                : 'claim'
    const objectives = [...(result.objectives ?? []), ...(result.intervalObjectives ?? [])]
    return {
      hash: Number(key),
      name,
      group,
      kind,
      status,
      expiration: expiration || undefined,
      action: state & 8 ? source : description,
      counts: state & 8 ? [] : counts(objectives),
    }
  }
  const summary = () => ({
    characterId,
    asOf: profile.responseMintedTimestamp,
    tracked,
    completed,
    unknown,
    hidden,
    complete: !!tracked && !unknown,
    scope:
      'Visible indexed entries matching filters. Missing profile data is unknown. Sources and expiration text do not prove current availability.',
  })
  if (args.kind === 'collection') {
    const all = profile.profileCollectibles?.data?.collectibles
    const local = profile.characterCollectibles?.data?.[characterId]?.collectibles
    const rows = []
    for (const [key, [name, itemHash, source, scope, type, rarity, group]] of Object.entries(data.collections)) {
      if (!matches([name, group, source].join(' '), args.query) || !matches(type, args.type) || !matches(rarity, args.rarity)) continue
      const result = (scope === 1 ? local : all)?.[key]
      if (result?.state === undefined) {
        unknown++
        continue
      }
      if (result.state & 6) {
        hidden++
        continue
      }
      tracked++
      const acquired = !(result.state & 1)
      if (acquired) completed++
      if (!acquired || args.includeCompleted) rows.push({ hash: Number(key), name, itemHash, type, group, rarity, source, acquired })
    }
    return { ...summary(), ...page(rows, args) }
  }
  if (args.kind === 'title') {
    const rows = []
    for (const [key, [name, hash, children, target, seal]] of Object.entries(data.titles)) {
      if (!matches(`${name} ${seal}`, args.query)) continue
      const final = account?.[hash] ?? personal?.[hash]
      const counter = profile.profilePresentationNodes?.data?.nodes?.[key]
      if (final?.state !== undefined && final.state & 24) {
        hidden++
        continue
      }
      const objective = final?.objectives?.[0]
      const required = objective?.completionValue || counter?.completionValue || target
      const progress = objective?.progress ?? counter?.progressValue
      const earned = !!((final?.state ?? 0) & (1 | 64))
      if (!earned && (!required || progress == null)) {
        unknown++
        continue
      }
      tracked++
      if (earned) completed++
      if (earned && !args.includeCompleted) continue
      const tasks = children.flatMap((h) => {
        const entry = data.records[h]
        if (!entry) {
          unknown++
          return []
        }
        const task = record(String(h), entry)
        return task && task.status !== 'claimed' ? [task] : []
      })
      rows.push({
        name,
        seal,
        hash,
        earned,
        progress,
        required,
        remaining: earned ? 0 : Math.max(0, required - progress!),
        status: earned
          ? 'claimed'
          : final && final.state & 32
            ? 'unowned'
            : final && !(final.state & 38) && progress! >= required
              ? 'claim'
              : 'incomplete',
        objectives: tasks.slice(0, args.query ? 30 : 3),
        otherObjectives: Math.max(0, tasks.length - (args.query ? 30 : 3)),
      })
    }
    rows.sort((a, b) => Number(a.earned) - Number(b.earned) || a.remaining - b.remaining)
    return { ...summary(), ...page(rows, args) }
  }
  const rows: NonNullable<ReturnType<typeof record>>[] = []
  let indexed = 0
  for (const [key, entry] of Object.entries(data.records)) {
    if (entry[1] !== args.kind) continue
    indexed++
    if (!matches(`${entry[0]} ${entry[6]}`, args.query) || (args.expiringOnly && !entry[4])) continue
    const task = record(key, entry)
    if (!task) continue
    tracked++
    if (task.status === 'claimed') completed++
    if (task.status !== 'claimed' || args.includeCompleted) rows.push(task)
  }
  const score = (t: (typeof rows)[number]) =>
    t.status === 'claim'
      ? 2
      : t.status !== 'incomplete'
        ? -1
        : t.counts.reduce((n, o) => n + (o.complete ? 1 : (o.progress || 0) / (o.target || 1)), 0) / Math.max(1, t.counts.length)
  rows.sort((a, b) => score(b) - score(a))
  return {
    ...summary(),
    indexed,
    ...page(rows, args),
    unavailable: !indexed ? 'No records for this category in the current manifest.' : undefined,
  }
}

export async function readJournal(client: BungieClient, member: Membership, args: Filter, sample?: Catalog) {
  const [profile, version] = await Promise.all([
    client.profile<Profile>(
      member,
      args.kind === 'collection'
        ? [Component.Characters, Component.Collectibles]
        : [Component.Characters, Component.PresentationNodes, Component.Records],
    ),
    client.catalogVersion(),
  ])
  const result = journal(profile, args.expiringOnly && args.kind === 'title' ? { ...args, kind: 'triumph' } : args, sample)
  const catalogStale = !!version && version !== indexVersion
  return { ...result, catalogStale, complete: result.complete && !catalogStale }
}

export async function questPath(client: BungieClient, member: Membership, args: Page & { hash?: number }) {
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
    const known = await questPage(client, profile, { characterId, offset: 0, limit: 15 })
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

export async function weekly(client: BungieClient, member: Membership, args: Page, sample?: Catalog) {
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
    questPage(client, profile, { characterId, offset: 0, limit: 12 }, true),
  ])
  const seasonal = journal(profile, { ...args, characterId, kind: 'seasonal', offset: 0, limit: 6 }, sample)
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
  const priority = (s: string) => (s === 'claim' ? 0 : s === 'incomplete' ? 1 : s === 'unknown' ? 2 : 3)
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
        activities.slice(0, 3).map(async (a) => {
          const def = await client.definition('DestinyActivityDefinition', a.activityHash)
          return { hash: a.activityHash, name: def?.displayProperties?.name, power: def?.activityLightLevel, modifiers: a.modifierHashes }
        }),
      )
      const names = [name, ...choices.map((c) => c.name)].flatMap((n) => n?.split(/[:(]/)[0]?.trim() || []).filter((n) => n.length >= 5)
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
