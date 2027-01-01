// The tools that design, preview and run builds.
import { z } from 'zod'

import { characterId, membershipId, textFilter } from './schemas.ts'
import { type Add, type Handlers, optionalTarget, outfitShapes } from './toolEntries.ts'

export const registerPlanning = (add: Add, h: Handlers) => {
  const { outfitInput } = outfitShapes(h)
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
      excludeSaved: excludeSaved
        .removeDefault()
        .optional()
        .describe('Exclude saved weapon and armor instances across all characters except explicit pins.'),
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
  const { planId: _planId, preview: _preview, ...single } = h.applyBuild.shape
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
}

export const registerExecution = (add: Add, h: Handlers) => {
  const { planId } = h.applyBuild.shape
  const { batchId, waitSeconds } = h.getBuildQueue.shape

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
}
