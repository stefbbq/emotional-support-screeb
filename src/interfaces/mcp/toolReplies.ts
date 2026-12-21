// Shapes what a tool returns: the status, a one-line summary, the data and the calls that can follow.
import { z } from 'zod'

import { dressBuild } from '../../application/planning/fashion.ts'
import type { Tool } from '../../application/usage/calls.ts'
import { hash, id, socketChange } from './schemas.ts'
import type { Args, Entry, Handlers } from './toolEntries.ts'

const payload = z.looseObject({
  status: z.string().optional(),
  reason: z.string().optional(),
  message: z.string().optional(),
  outcome: z.union([z.string(), z.looseObject({ message: z.string().optional() })]).optional(),
  builds: z.array(z.unknown()).optional(),
  gaps: z.array(z.unknown()).optional(),
})

export const output = z.object({
  status: z.string(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()),
  next: z
    .array(z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()), missing: z.array(z.string()), effect: z.string() }))
    .optional(),
  simulated: z.boolean().optional(),
})

const success = (payload: z.input<typeof output>, review: boolean) => {
  const structuredContent = output.parse({ ...payload, simulated: review || undefined })

  return {
    structuredContent,
    content: [
      { type: 'text' as const, text: JSON.stringify(structuredContent) },
      ...(review ? [{ type: 'text' as const, text: 'Sandbox simulation. No live player data.' }] : []),
    ],
  }
}

const failure = (message: string, code = 'INVALID_REQUEST') => {
  const recovery = /permission/i.test(message)
    ? 'Check the connection permissions.'
    : /expired|superseded|stale/i.test(message)
      ? 'Check current state and preview again.'
      : 'Check the supplied fields and current state before retrying.'

  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ code, message, recovery }) }] }
}

export const reply = async (p: { h: Handlers; entries: Map<Tool, Entry>; review: boolean }, name: Tool, entry: Entry, input: Args) => {
  const { h, entries, review } = p
  const { builds } = h.previewBuildQueue.shape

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
        if (!style.ready) return failure(style.reason ?? style.issues?.join(' ') ?? 'Outfit cannot be verified.', 'OUTFIT_UNAVAILABLE')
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

    const suggest = (tool: Tool, args: Args, missing: string[] = []) => {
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
}
