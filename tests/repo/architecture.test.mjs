import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'
import { dirname, join, relative, resolve } from 'node:path'

const core = { shared: ['shared'], domain: ['shared', 'domain'], application: ['shared', 'domain', 'application'] }
// Storage and Bungie clients never reach up into HTTP or MCP. Only src/worker wires the layers together.
const outer = { infrastructure: [...core.application, 'infrastructure'], interfaces: [...core.application, 'infrastructure', 'interfaces'] }

test('core modules depend inward and keep Cloudflare and the MCP SDK at the boundary', () => {
  const root = resolve('src')
  const layers = new Set()

  for (const file of readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts'))) {
    const layer = file.split(/[\\/]/)[0]

    layers.add(layer)
    const allowed = core[layer] ?? outer[layer]

    if (!allowed) continue
    const body = readFileSync(join(root, file), 'utf8')

    if (core[layer]) assert.doesNotMatch(body, /\b(?:fetch\s*\(|(?:DurableObjectStorage|DurableObjectTransaction|McpServer)\b)/)
    const imports = ts.preProcessFile(body, true, true).importedFiles

    for (const { fileName: name } of imports) {
      if (!name.startsWith('.')) {
        assert.ok(outer[layer], `${file} imports ${name}`)
        continue
      }

      const dependency = relative(root, resolve(root, dirname(file), name)).split(/[\\/]/)[0]

      // The server reports the package version, so adapters may read the manifest.
      if (outer[layer] && dependency === '..' && name.endsWith('/package.json')) continue
      assert.ok(allowed.includes(dependency), `${file} imports ${name}`)
    }
  }

  assert.deepEqual([...layers].sort(), ['application', 'domain', 'index.ts', 'infrastructure', 'interfaces', 'shared', 'worker'])
})
