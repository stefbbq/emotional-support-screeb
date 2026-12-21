// The read-only tools: discovery, Guardian and inventory lookups and progression.
import { z } from 'zod'

import type { Tool } from '../../application/usage/calls.ts'
import limits from './limits.json' with { type: 'json' }
import { expectedBuild, hash, id, page, slotNumber, textFilter } from './schemas.ts'
import { type Add, type Entry, type Handlers, describe, optionalTarget, terms } from './toolEntries.ts'

// A search word found in a tool's name counts this much. One found in its description counts 1.
const NAME_WORD_SCORE = 4

export const registerInspection = (add: Add, h: Handlers, entries: Map<Tool, Entry>) => {
  add(
    'screeb_discover',
    'Find a Screeb capability',
    'Optional help for unfamiliar Destiny requests. Search by intent for allowed tools, fields and examples. Known tasks can be called directly.',
    'read',
    { intent: textFilter, tool: textFilter },
    async (a) => {
      const words = a.intent?.toLowerCase().match(/[a-z0-9]+/g) ?? []

      const matches = [...entries]
        .filter(([name]) => (a.tool ? name === a.tool : name !== 'screeb_discover'))
        .map(([name, entry]) => ({
          name,
          entry,
          score: words.reduce(
            (n, w) => n + (terms[name].split(' ').includes(w) ? NAME_WORD_SCORE : entry.description.toLowerCase().includes(w) ? 1 : 0),
            0,
          ),
        }))
        .filter((r) => !words.length || r.score > 0)
        .sort((a, b) => b.score - a.score)

      const capabilities = matches
        .slice(0, words.length ? limits.discovery.matches : limits.discovery.all)
        .map(({ name, entry }) =>
          a.tool || words.length ? describe(name, entry) : { tool: name, title: entry.title, effect: entry.effect },
        )

      return { value: { capabilities, examplesAreIllustrative: true } }
    },
  )
  add(
    'guardian_inspect',
    'Inspect a Guardian',
    'Look up character IDs, membership, live equipment, saved slots, slot health or saved settings. Use inspectSlot for reported plugs and elementRows for grid positions.',
    'read',
    {
      ...optionalTarget,
      view: z
        .enum(['characters', 'account', 'equipped', 'loadouts', 'audit', 'presets', 'preferences', 'outfits', 'verify'])
        .default('characters'),
      inspectSlot: slotNumber.optional(),
      layout: z.literal('elementRows').optional(),
      expected: expectedBuild.optional(),
      ...page,
    },
    (a) => {
      switch (a.view) {
        case 'account':
          return h.getAccount.run(a)
        case 'equipped':
          return h.getGear.run(a)
        case 'loadouts':
          return h.getLoadouts.run(a)
        case 'audit':
          return h.auditLoadouts.run(a)
        case 'presets':
          return h.getLoadoutPresets.run(a)
        case 'preferences':
          return h.getBuildPreferences.run(a)
        case 'outfits':
          return h.fashionLoadout.run({ ...a, action: 'list' })
        case 'verify':
          return h.verifyBuild.run(a)
        default:
          return h.getCharacters.run(a)
      }
    },
  )
  add(
    'inventory_search',
    'Search owned items',
    'Search all characters, vault and Postmaster before paging. Use ready for class-compatible gear, sockets for one itemId, rolls for duplicate quality or recent for new drops. Partial counts are lower bounds.',
    'read',
    {
      ...h.searchInventory.shape,
      detail: z.enum(['owned', 'ready', 'sockets', 'rolls', 'recent']).optional(),
      itemId: id.optional(),
      socketIndex: h.inspectBuildItem.shape.socketIndex,
      mode: h.evaluateLoot.shape.mode,
      offset: page.offset,
      limit: z.number().int().min(1).max(limits.progress).optional(),
    },
    (a) => {
      switch (a.detail ?? (a.itemId ? 'sockets' : 'owned')) {
        case 'sockets':
          return h.inspectBuildItem.run(a)
        case 'ready':
          return h.getBuildInventory.run(a)
        case 'rolls':
          return h.evaluateLoot.run(a)
        case 'recent':
          return h.getRecentLoot.run({ ...a, refresh: false })
        default:
          return h.searchInventory.run(a)
      }
    },
  )
  const { kind: _kind, ...journal } = h.getCollectionProgress.shape

  add(
    'progress_guide',
    'Plan progression',
    'Find next steps, Guardian Rank requirements, missing unlocks, weekly rewards or a quest path. Use collection for unlocks regardless of current ownership. Defaults to the most recent character.',
    'read',
    {
      ...journal,
      ...optionalTarget,
      hash: hash.optional(),
      expiringOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(limits.journey).optional(),
      focus: z
        .enum([
          'overview',
          'rank',
          'unlocks',
          'aspects',
          'collection',
          'pattern',
          'catalyst',
          'title',
          'triumph',
          'seasonal',
          'path',
          'quests',
          'rotation',
          'weekly',
        ])
        .default('overview'),
    },
    (a) => {
      switch (a.focus) {
        case 'collection':
        case 'pattern':
        case 'catalyst':
          return h.getCollectionProgress.run({ ...a, kind: a.focus })
        case 'title':
        case 'triumph':
        case 'seasonal':
          return h.getTriumphProgress.run({ ...a, kind: a.focus })
        case 'rotation':
          return h.getRotation.run(a)
        case 'quests':
          return h.getProgress.run(a)
        case 'path':
          return h.getQuestPath.run(a)
        case 'weekly':
          return h.getWeeklyOpportunities.run(a)
        default:
          return h.getNextSteps.run(a)
      }
    },
  )
}
