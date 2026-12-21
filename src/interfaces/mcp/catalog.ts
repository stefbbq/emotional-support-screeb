import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import release from '../../../package.json' with { type: 'json' }
import { type Tool, toolNames } from '../../application/usage/calls.ts'
import { registerExecution, registerPlanning } from './buildTools.ts'
import { registerGear } from './gearTools.ts'
import { registerInspection } from './inspectTools.ts'
import { instructions } from './instructions.ts'
import { type Result } from './result.ts'
import type { Args, Entry, Handlers, Shape } from './toolEntries.ts'
import { output, reply } from './toolReplies.ts'

// Application handlers own validation of their specific projections, defaults and limits.
export const handler = <S extends Shape>(shape: S, run: (input: z.output<z.ZodObject<S>>) => Promise<Result>) => {
  const schema = z.object(shape)

  return { shape, run: (input: Args) => run(schema.parse(input)) }
}

export const publishCatalog = (h: Handlers, resource: string, canWrite: boolean, review: boolean) => {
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

  const add = <S extends Shape>(
    name: Tool,
    title: string,
    description: string,
    effect: Entry['effect'],
    shape: S,
    run: (input: z.output<z.ZodObject<S>>) => Promise<Result>,
  ) => {
    if (!canWrite && (effect === 'gear' || effect === 'queue')) return
    const schema = z.strictObject(shape)

    entries.set(name, { title, description, effect, schema, run: (args) => run(schema.parse(args)) })
  }

  // Registration order is the order discovery lists tools in.
  registerInspection(add, h, entries)
  registerPlanning(add, h)
  registerGear(add, h)
  registerExecution(add, h)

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
      (input) => reply({ h, entries, review }, name, entry, input as Args),
    )
  }

  return server
}
