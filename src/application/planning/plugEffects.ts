// Reads which plugs the subclass can take, and resolves what each plug on the account does.
import { exotic } from '../../domain/inventory/inventory.ts'
import { catalogPlug } from '../../domain/inventory/catalog.ts'
import type { BungieClient } from '../../domain/game.ts'
import { type GearProfile, type ItemDetails, itemDefinition } from '../../domain/inventory/inventory.ts'
import { type Effect, type Request, type Scene } from './buildCandidates.ts'
import type { Candidate } from './search.ts'
import { socketChoices } from './sockets.ts'

const MAX_PLUG_LOOKUPS = 20

export type PlugChoices = Awaited<ReturnType<typeof plugChoices>>

export const plugChoices = async (
  client: BungieClient,
  def: Parameters<typeof socketChoices>[1] | undefined,
  item: ItemDetails,
  profile: GearProfile,
  characterId: string,
) => {
  const subSockets = item.sockets?.data?.sockets ?? []

  const available = await Promise.all(
    subSockets.map(async (s, index) => {
      if (!def || s.isVisible === false) return []
      const options = await socketChoices(client, def, item, profile, characterId, index, false)

      return options.filter(
        (o) => o.source === 'installed' || (o.canInsert === true && !o.failureIndexes?.length && o.source !== 'definition'),
      )
    }),
  )

  return { subSockets, available }
}

export const plugEffects = async (
  client: BungieClient,
  args: Request,
  rows: Candidate[],
  coverage: Scene['coverage'],
  profile: GearProfile,
  available: PlugChoices['available'],
) => {
  const profileSockets = profile.itemComponents?.sockets?.data ?? {}
  const fallback = new Map<number, Effect>()
  const effect = (hash: number) => catalogPlug(hash) ?? fallback.get(hash)
  // With a matching bundled catalog, unknown entries are often empty or cosmetic plugs.
  const bundled = args.design && coverage.catalogVersion && !coverage.catalogStale

  const missing = new Set(
    bundled
      ? []
      : available
          .flat()
          .map((o) => o.plugHash)
          .filter((h) => !effect(h)),
  )

  if (!coverage.catalogVersion)
    for (const row of rows) {
      for (const s of profileSockets[row.itemId!]?.sockets ?? []) if (s.plugHash) missing.add(s.plugHash)
    }

  await Promise.all(
    [...missing].slice(0, MAX_PLUG_LOOKUPS).map(async (hash) => {
      const plug = await client.definition(itemDefinition, hash)

      if (plug?.displayProperties?.name)
        fallback.set(hash, {
          hash,
          name: plug.displayProperties.name,
          effect: plug.displayProperties.description ?? '',
          type: plug.itemTypeDisplayName ?? '',
          category: plug.plug?.plugCategoryIdentifier ?? '',
        })
    }),
  )
  return effect
}

export const activeEffects = (rows: Candidate[], profile: GearProfile, effect: Scene['effect']) => {
  const profileSockets = profile.itemComponents?.sockets?.data ?? {}

  const effects = (r: Candidate) => {
    const list = profileSockets[r.itemId!]?.sockets ?? []
    const hashes = list.flatMap((s) => (s.isEnabled !== false && s.plugHash ? [s.plugHash] : []))

    if (r.intrinsicHash && exotic(r)) hashes.push(r.intrinsicHash)
    return [...new Set(hashes)].map(effect).filter((e): e is Effect => !!e && !e.name.startsWith('Empty '))
  }

  return new Map(rows.map((r) => [r, effects(r)]))
}
