import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import type { handlers } from './tools.ts'
import { type Result } from './result.ts'
import { instructions } from './instructions.ts'
import { characterId, expectedBuild, hash, id, membershipId, page, slotNumber, socketChange, textFilter } from './schemas.ts'
import { type Tool, toolNames } from '../../application/usage/calls.ts'
import { dressBuild } from '../../application/planning/fashion.ts'
import release from '../../../package.json' with { type: 'json' }

type Shape = z.ZodRawShape
type Args = Record<string, unknown>

// Application handlers own validation of their specific projections, defaults and limits.
export function handler<S extends Shape>(shape: S, run: (input: z.output<z.ZodObject<S>>) => Promise<Result>) {
  const schema = z.object(shape)
  return { shape, run: (input: Args) => run(schema.parse(input)) }
}

const examples: Record<Tool, Args> = {
  screeb_discover: { intent: 'find catalyst progress' },
  guardian_inspect: { view: 'characters' },
  inventory_search: { type: 'Pulse Rifle', perk: 'Incandescent' },
  progress_guide: { focus: 'catalyst' },
  build_design: { characterId: '100', goal: 'Grandmaster survivability' },
  build_preview: { characterId: '100', builds: [{ itemIds: ['101'], slot: 7 }] },
  operation_status: { waitSeconds: 0 },
  gear_move: { characterId: '100', itemIds: ['101'], destination: 'equipped' },
  gear_configure: { characterId: '100', changes: [{ itemId: '101', socketIndex: 1, plugHash: 200 }] },
  loadout_save: { characterId: '100', slot: 7 },
  loadout_equip: { characterId: '100', slot: 7 },
  loadout_style: { characterId: '100', slot: 7, appearance: { name: 'Void' } },
  build_execute: { batchId: '00000000-0000-4000-8000-000000000001' },
  operation_update: { batchId: '00000000-0000-4000-8000-000000000001', action: 'pause', revision: '00000000-0000-4000-8000-000000000002' },
  preferences_update: { action: 'update', values: { explosivePve: true } },
  loot_checkpoint: {},
}
const terms: Record<Tool, string> = {
  screeb_discover: 'help guide supported capabilities',
  guardian_inspect: 'account character classes slots outfits loadouts presets inspect',
  inventory_search: 'owned guns perks vault rolls item loot quality duplicates postmaster',
  progress_guide: 'rank unlock aspects quests catalyst catalysts triumph weekly what next missing',
  build_design: 'recommend design optimize armor fashion pvp pve collection',
  build_preview: 'preview validate checks costs gaps approve kit',
  operation_status: 'status progress verify finished saved pending',
  gear_move: 'transfer equip gun vault withdraw',
  gear_configure: 'socket perk mod shader ornament artifact fragment',
  loadout_save: 'snapshot save current overwrite',
  loadout_equip: 'recall equip loadout',
  loadout_style: 'rename color icon',
  build_execute: 'start execute approved build',
  operation_update: 'resume retry stop pause cancel skip revise',
  preferences_update: 'preferences remember preset outfits',
  loot_checkpoint: 'baseline checkpoint track drops',
}
type Entry = {
  title: string
  description: string
  effect: 'read' | 'gear' | 'data' | 'queue'
  schema: z.ZodObject
  run: (input: Args) => Promise<Result>
}
const payload = z.looseObject({
  status: z.string().optional(),
  reason: z.string().optional(),
  message: z.string().optional(),
  outcome: z.union([z.string(), z.looseObject({ message: z.string().optional() })]).optional(),
  builds: z.array(z.unknown()).optional(),
  gaps: z.array(z.unknown()).optional(),
})
const output = z.object({
  status: z.string(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()),
  next: z
    .array(z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), missing: z.array(z.string()), effect: z.string() }))
    .optional(),
  simulated: z.boolean().optional(),
})
function success(payload: z.input<typeof output>, review: boolean) {
  const structuredContent = output.parse({ ...payload, simulated: review || undefined })
  return {
    structuredContent,
    content: [
      { type: 'text' as const, text: JSON.stringify(structuredContent) },
      ...(review ? [{ type: 'text' as const, text: 'Sandbox simulation. No live player data.' }] : []),
    ],
  }
}

function failure(message: string, code = 'INVALID_REQUEST') {
  const recovery = /permission/i.test(message)
    ? 'Check the connection permissions.'
    : /expired|superseded|stale/i.test(message)
      ? 'Check current state and preview again.'
      : 'Check the supplied fields and current state before retrying.'
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ code, message, recovery }) }] }
}
function describe(name: Tool, entry: Entry) {
  const fields = entry.schema.shape
  return { tool: name, description: entry.description, effect: entry.effect, arguments: Object.keys(fields), example: examples[name] }
}

export function publishCatalog(h: ReturnType<typeof handlers>, resource: string, canWrite: boolean, review: boolean) {
  const server = new McpServer(
    {
      name: 'emotional-support-screeb',
      version: release.version,
      icons: [
        { src: new URL('/assets/screeb.svg', resource).href, mimeType: 'image/svg+xml' },
        { src: new URL('/favicon.png', resource).href, mimeType: 'image/png', sizes: ['512x512'] },
      ],
    },
    { instructions: (review ? 'Reviewer sandbox. Label sample data and changes as simulated. ' : '') + instructions },
  )
  const entries = new Map<Tool, Entry>()
  function add<S extends Shape>(
    name: Tool,
    title: string,
    description: string,
    effect: Entry['effect'],
    shape: S,
    run: (input: z.output<z.ZodObject<S>>) => Promise<Result>,
  ) {
    if (!canWrite && (effect === 'gear' || effect === 'queue')) return
    const schema = z.strictObject(shape)
    entries.set(name, { title, description, effect, schema, run: (args) => run(schema.parse(args)) })
  }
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
            (n, w) => n + (terms[name].split(' ').includes(w) ? 4 : entry.description.toLowerCase().includes(w) ? 1 : 0),
            0,
          ),
        }))
        .filter((r) => !words.length || r.score > 0)
        .sort((a, b) => b.score - a.score)
      const capabilities = matches
        .slice(0, words.length ? 3 : 16)
        .map(({ name, entry }) =>
          a.tool || words.length ? describe(name, entry) : { tool: name, title: entry.title, effect: entry.effect },
        )
      return { value: { capabilities, examplesAreIllustrative: true } }
    },
  )
  const target = { membershipId, characterId }
  const optionalTarget = { membershipId, characterId: characterId.optional() }
  const wardrobe = h.fashionLoadout.shape
  const { action: _action, approval: _approval, ...outfit } = wardrobe
  const outfitInput = z.strictObject(outfit)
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
      limit: z.number().int().min(1).max(60).optional(),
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
      limit: z.number().int().min(1).max(15).optional(),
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
  const { mode: _mode, ...brief } = h.evaluateBuild.shape
  const { requests, grid } = h.designCollection.shape
  const { avoidExotics, retain, artifactMods, armorMods, excludeSaved, limit, equippedOnly } = h.compareBuilds.shape
  add(
    'build_design',
    'Design a build',
    'Delegate a goal, armor set, look or 20-slot grid. Use validate for exact kits, fill to keep supplied choices or optimize to keep only required choices. For a finished kit go directly to preview.',
    'read',
    {
      ...brief,
      mode: z.enum(['design', 'validate', 'fill', 'optimize', 'compare', 'armor', 'fashion', 'cosmetics']).optional(),
      requests,
      grid,
      avoidExotics,
      retain,
      artifactMods: artifactMods.removeDefault().optional(),
      armorMods: armorMods.removeDefault().optional(),
      excludeSaved: excludeSaved.removeDefault().optional(),
      limit: limit.removeDefault().optional(),
      equippedOnly: equippedOnly.removeDefault().optional(),
      exotic: textFilter,
      outfit: outfitInput.optional(),
    },
    (a) => {
      if (a.grid || a.requests) {
        if (Object.keys(a).some((k) => !['mode', 'membershipId', 'characterId', 'goal', 'grid', 'preferences', 'requests'].includes(k)))
          throw Error('Put requirements and choices inside each request.')
        if (a.mode && a.mode !== 'design') throw Error('Use design mode for collections.')
        return h.designCollection.run(a)
      }
      if (a.outfit && !['design', 'fill', 'optimize', 'fashion', 'cosmetics'].includes(a.mode ?? 'design'))
        throw Error('Supply an outfit with design, fill or optimize.')
      switch (a.mode) {
        case 'validate':
        case 'fill':
        case 'optimize':
          return h.evaluateBuild.run(a)
        case 'compare':
          return h.compareBuilds.run(a)
        case 'armor':
          return h.optimizeArmor.run({ ...a, ...a.statGoals })
        case 'fashion':
        case 'cosmetics':
          return h.fashionLoadout.run({
            ...a.outfit,
            goal: a.goal ?? a.outfit?.goal,
            subclass: a.subclass ?? a.outfit?.subclass,
            characterId: a.characterId,
            membershipId: a.membershipId,
            action: a.mode === 'fashion' ? 'preview' : 'options',
          })
        default:
          if (a.itemIds || a.sockets) throw Error('Choose validate, fill or optimize for submitted gear.')
          return h.designBuild.run(a)
      }
    },
  )
  const { planId, preview: _preview, ...single } = h.applyBuild.shape
  const { builds, nextBuilds, keepOnCharacter } = h.previewBuildQueue.shape
  add(
    'build_preview',
    'Preview a build',
    'Pass proposalId alone or check exact items and sockets. Use builds for background saves (1–10 plus up to 10 nextBuilds), or itemIds for a single foreground kit. Include every required fragment and cosmetic.',
    'read',
    {
      ...single,
      characterId: characterId.optional(),
      proposalId: z.string().uuid().optional(),
      builds: builds.optional(),
      nextBuilds,
      keepOnCharacter,
    },
    (a) => {
      if (a.proposalId) {
        if (Object.keys(a).some((k) => k !== 'proposalId' && k !== 'keepOnCharacter'))
          throw Error('Use the proposal ID alone or send the complete revised build.')
        return h.previewBuildQueue.run({ ...h.proposals.resolve(a.proposalId), keepOnCharacter: a.keepOnCharacter })
      }
      if (a.builds) {
        if (Object.keys(a).some((k) => !['membershipId', 'characterId', 'builds', 'nextBuilds', 'keepOnCharacter'].includes(k)))
          throw Error('Put per-build choices inside builds.')
        return h.previewBuildQueue.run(a)
      }
      if (!a.itemIds || a.nextBuilds || a.keepOnCharacter) throw Error('Supply itemIds or a builds array.')
      return h.applyBuild.run({ ...a, preview: true })
    },
  )
  const { batchId, waitSeconds, full } = h.getBuildQueue.shape
  add(
    'operation_status',
    'Check operation status',
    'Check a batchId or a direct operationId without repeating a write. Omit both for the latest queue. Request full diagnostics only for troubleshooting.',
    'read',
    { membershipId, batchId, operationId: h.verifyLoadout.shape.operationId.optional(), waitSeconds, full },
    (a) => {
      if (a.operationId && a.batchId) throw Error('Choose one operation or batch.')
      return a.operationId ? h.verifyLoadout.run(a) : h.getBuildQueue.run(a)
    },
  )
  add(
    'loot_checkpoint',
    'Record loot baseline',
    'Record the current inventory as the baseline for future drop comparisons on request. Changes private tracking data only.',
    'data',
    { membershipId },
    (a) => h.getRecentLoot.run({ ...a, refresh: true }),
  )
  add(
    'preferences_update',
    'Update saved preferences',
    'Only on request, update or clear persistent build defaults, or save or delete a named outfit. No gear changes.',
    'data',
    {
      action: z.enum(['update', 'clear', 'save_outfit', 'delete_outfit']),
      values: h.setBuildPreferences.shape.values,
      outfit: outfitInput.optional(),
    },
    (a) => {
      if (a.action === 'save_outfit' || a.action === 'delete_outfit') {
        if (!a.outfit?.name || a.values) throw Error('Specify only a named outfit.')
        return h.fashionLoadout.run({ ...a.outfit, action: a.action === 'save_outfit' ? 'save' : 'delete' })
      }
      if (a.outfit) throw Error('Choose the outfit action explicitly.')
      return h.setBuildPreferences.run(a)
    },
  )
  add(
    'gear_move',
    'Move owned gear',
    'Move exact itemIds. Only equipped changes worn gear. Equipping includes necessary vault moves and replacement of equipped items on other characters. For inventory or vault supply one item.',
    'gear',
    {
      ...target,
      itemIds: h.equipGear.shape.itemIds,
      destination: z.enum(['inventory', 'vault', 'equipped']),
      preview: z.boolean().optional(),
    },
    (a) => {
      if (a.destination === 'equipped') return a.preview !== undefined ? h.equipBuild.run(a) : h.equipGear.run(a)
      if (a.itemIds.length !== 1 || a.preview !== undefined) throw Error('Transfers take exactly one item and do not support preview.')
      return h.transferGear.run({ ...a, itemId: a.itemIds[0], toVault: a.destination === 'vault' })
    },
  )
  add(
    'gear_configure',
    'Configure gear sockets',
    'Change specific mods, weapon perks, artifact perks, fragments or cosmetics. Defaults to preview. For a themed look repeat the exact outfit with its approval token. Free changes only.',
    'gear',
    {
      ...target,
      changes: h.setBuildSockets.shape.changes.optional(),
      preview: z.boolean().default(true),
      outfit: outfitInput.optional(),
      approval: wardrobe.approval,
    },
    (a) => {
      if (a.outfit) {
        if (a.changes || (!a.preview && !a.approval)) throw Error('Apply a previewed outfit with its approval and no separate changes.')
        return h.fashionLoadout.run({
          ...a.outfit,
          characterId: a.characterId,
          membershipId: a.membershipId,
          approval: a.approval,
          action: a.preview ? 'preview' : 'apply',
        })
      }
      return h.setBuildSockets.run(a)
    },
  )
  add(
    'loadout_save',
    'Save equipped gear',
    'Snapshot what is equipped now. Supply expected items and sockets when known. Explicit overwrite approval replaces the name, color and icon. Never use to bypass a blocked build.',
    'gear',
    h.saveLoadout.shape,
    h.saveLoadout.run,
  )
  add(
    'loadout_equip',
    'Recall a saved loadout',
    'Equip an existing in-game slot, including any necessary replacements on other characters.',
    'gear',
    h.equipLoadout.shape,
    h.equipLoadout.run,
  )
  add(
    'loadout_style',
    'Style a saved loadout',
    'Change only the name, icon or color of a saved slot. Defaults to preview and preserves unspecified fields.',
    'gear',
    h.customizeLoadout.shape,
    h.customizeLoadout.run,
  )
  add(
    'build_execute',
    'Execute approved builds',
    'Start an approved batchId or apply one foreground planId with characterId. Repeat only the same planId for foreground continuation. A batch runs automatically.',
    'gear',
    { ...optionalTarget, batchId, planId, waitSeconds, approved: z.literal(true) },
    (a) => {
      if (!!a.planId === !!a.batchId) throw Error('Supply exactly one approved preview ID.')
      if (a.batchId && (a.characterId || a.membershipId)) throw Error('A batch ID already identifies its player and character.')
      if (a.batchId) return h.controlBuildQueue.run({ batchId: a.batchId, action: 'start', waitSeconds: a.waitSeconds })
      return h.applyBuild.run({ planId: a.planId, characterId: a.characterId, membershipId: a.membershipId, preview: false })
    },
  )
  add(
    'operation_update',
    'Update a running collection',
    'Use the current revision to pause, resume, skip, revise or explicitly cancel a batch. Skip and revise return a new preview for approval. Dismissing a prompt leaves work paused.',
    'queue',
    { ...h.controlBuildQueue.shape, revision: z.string().uuid(), action: z.enum(['pause', 'resume', 'skip', 'revise', 'cancel']) },
    h.controlBuildQueue.run,
  )

  for (const name of toolNames) {
    const entry = entries.get(name)
    if (!entry) continue
    const read = entry.effect === 'read'
    server.registerTool(
      name,
      {
        description: entry.description,
        inputSchema: entry.schema,
        outputSchema: output,
        annotations: { title: entry.title, readOnlyHint: read, idempotentHint: read, destructiveHint: !read, openWorldHint: false },
      },
      async (input) => {
        try {
          const result = await entry.run(input as Args)
          if ('error' in result) return failure(result.error, result.code)
          const value = result.value
          const data = payload.parse(Array.isArray(value) ? { items: value } : (value ?? {}))
          const args = input as Args
          if (name === 'build_design' && data.builds?.length && !data.gaps?.length) {
            if (args.outfit) {
              const selection = builds.element.parse(data.builds[0])
              const look = await h.fashionLoadout.run({
                ...(args.outfit as Args),
                characterId: data.characterId,
                membershipId: args.membershipId,
                armorIds: z.array(z.looseObject({ armorIds: z.array(id) })).parse(data.options)[0].armorIds,
                action: 'preview',
              })
              if ('error' in look) return failure(look.error, 'OUTFIT_UNAVAILABLE')
              const style = z
                .looseObject({ ready: z.boolean().optional(), reason: z.string().optional(), issues: z.array(z.string()).optional() })
                .parse(look.value)
              if (style.status === 'waiting')
                return success({ status: 'waiting', summary: style.reason ?? 'Waiting for outfit details', data: style }, review)
              if (!style.ready)
                return failure(style.reason ?? style.issues?.join(' ') ?? 'Outfit cannot be verified.', 'OUTFIT_UNAVAILABLE')
              dressBuild(
                selection,
                z.array(socketChange).parse(style.sockets),
                z.array(socketChange.extend({ fallbackShader: hash })).parse(style.alternatives ?? []),
              )
              data.builds[0] = builds.element.parse(selection)
              data.outfit = style.preview
              data.flexibleShaders = style.alternatives
            }
            const proposal = h.previewBuildQueue.shape
            const proposalInputs = z
              .object(proposal)
              .parse({ characterId: data.characterId, membershipId: args.membershipId, builds: data.builds, nextBuilds: data.nextBuilds })
            data.proposalId = h.proposals.remember(proposalInputs)
          }
          const status =
            data.status ??
            (typeof data.outcome === 'string' ? data.outcome : undefined) ??
            (data.pending ? 'pending' : data.ready === false ? 'blocked' : data.complete === false ? 'partial' : 'ok')
          const next: NonNullable<z.infer<typeof output>['next']> = []
          function suggest(tool: Tool, args: Args, missing: string[] = []) {
            const dest = entries.get(tool)
            if (!dest) return
            const complete = dest.schema.safeParse(missing.includes('approved') ? { ...args, approved: true } : args)
            if (!complete.success) return
            next.push({ tool, arguments: args, missing, effect: dest.effect })
          }
          if (name === 'build_design' && data.proposalId) suggest('build_preview', { proposalId: data.proposalId })
          if (name === 'build_preview' && status === 'preview') {
            if (data.batchId) suggest('build_execute', { batchId: data.batchId }, ['approved'])
            else if (data.planId)
              suggest(
                'build_execute',
                {
                  characterId: input.characterId,
                  ...(input.membershipId ? { membershipId: input.membershipId } : {}),
                  planId: data.planId,
                },
                ['approved'],
              )
          }
          if (status === 'running' && data.batchId) suggest('operation_status', { batchId: data.batchId })
          if (['pending', 'accepted'].includes(status) && data.operationId)
            suggest('operation_status', {
              operationId: data.operationId,
              ...(input.membershipId ? { membershipId: input.membershipId } : {}),
            })
          const summary =
            (typeof data.outcome === 'object' ? data.outcome.message : undefined) ??
            data.message ??
            data.reason ??
            (data.detailStatus === 'unverified' ? 'Slot saved. Some socket details are still unverified.' : `${entry.title} (${status})`)
          return success({ status, summary, data, next: next.length ? next : undefined }, review)
        } catch (e) {
          return failure(
            e instanceof z.ZodError
              ? e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ')
              : e instanceof Error
                ? e.message
                : 'Check the requested inputs.',
          )
        }
      },
    )
  }
  return server
}
