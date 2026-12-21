import { CollectibleState, RecordState } from '../../domain/enums.ts'
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { classes, requireCharacter } from '../../domain/inventory/inventory.ts'
import { type Profile, counts } from './progress.ts'
import { type Catalog, type Entry, journeyIndex as catalog, indexVersion } from '../../domain/progression/indexes.ts'

const NOT_CLAIMABLE = RecordState.Unowned | RecordState.Incomplete | RecordState.RewardUnavailable
const SEARCHED_TITLE_TASKS = 30
const LISTED_TITLE_TASKS = 3
// Sorts a claimable record ahead of any partly finished one, whose score is at most 1.
const CLAIM_FIRST = 2

export type { Catalog }

export type Page = { characterId?: string; className?: string; query?: string; offset: number; limit: number }
export const matches = (s: string, q?: string) => !q || s.toLowerCase().replaceAll('’', "'").includes(q.toLowerCase().replaceAll('’', "'"))

export const page = <T>(rows: T[], p: Page) => {
  return {
    total: rows.length,
    items: rows.slice(p.offset, p.offset + p.limit),
    nextOffset: p.offset + p.limit < rows.length ? p.offset + p.limit : null,
  }
}

export const character = (profile: Profile, args: Page) => {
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

export const journal = (profile: Profile, args: Filter, data = catalog) => {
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

    if (state & RecordState.Invisible || (state & RecordState.Obscured && kind !== 'catalyst')) {
      hidden++
      return
    }

    const status =
      state & RecordState.Redeemed
        ? 'claimed'
        : state & RecordState.Unowned
          ? 'unowned'
          : state & RecordState.Obscured
            ? 'obscured'
            : state & RecordState.Incomplete
              ? 'incomplete'
              : state & RecordState.RewardUnavailable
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
      action: state & RecordState.Obscured ? source : description,
      counts: state & RecordState.Obscured ? [] : counts(objectives),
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

      if (result.state & (CollectibleState.Obscured | CollectibleState.Invisible)) {
        hidden++
        continue
      }

      tracked++
      const acquired = !(result.state & CollectibleState.NotAcquired)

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

      if (final?.state !== undefined && final.state & (RecordState.Obscured | RecordState.Invisible)) {
        hidden++
        continue
      }

      const objective = final?.objectives?.[0]
      const required = objective?.completionValue || counter?.completionValue || target
      const progress = objective?.progress ?? counter?.progressValue
      const earned = !!((final?.state ?? 0) & (RecordState.Redeemed | RecordState.CanEquipTitle))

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
          : final && final.state & RecordState.Unowned
            ? 'unowned'
            : final && !(final.state & NOT_CLAIMABLE) && progress! >= required
              ? 'claim'
              : 'incomplete',
        objectives: tasks.slice(0, args.query ? SEARCHED_TITLE_TASKS : LISTED_TITLE_TASKS),
        otherObjectives: Math.max(0, tasks.length - (args.query ? SEARCHED_TITLE_TASKS : LISTED_TITLE_TASKS)),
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
      ? CLAIM_FIRST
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

export const readJournal = async (client: BungieClient, member: Membership, args: Filter, sample?: Catalog) => {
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
