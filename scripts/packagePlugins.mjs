import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

const skill = 'skills/destiny-loadouts/SKILL.md'

const root = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root))

// Both releases use the same version as the Worker. OpenAI limits its display name to 30 characters.
export const packages = () => {
  const manifest = JSON.parse(read('plugins/chatgpt/plugin.json'))
  manifest.version = JSON.parse(read('package.json')).version
  const connection = JSON.parse(read('plugins/chatgpt/mcp.json'))
  const listing = manifest.extensions['com.openai'].interface
  const icon = listing.logo.replace(/^\.\//, '')

  if (icon !== 'assets/screeb.png' || listing.composerIcon !== listing.logo) throw Error('Invalid plugin logo path')

  const claude = {
    name: manifest.name,
    displayName: 'D2 MCP: Emotional Support Screeb by stefbbq',
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    license: 'LicenseRef-Proprietary',
    icon: './.claude-plugin/icon.png',
    supportUrl: listing.supportURL,
    privacyPolicyUrl: listing.privacyPolicyURL,
    termsOfServiceUrl: listing.termsOfServiceURL,
    mcpServers: { screeb: { type: 'http', url: connection.mcpServers.screeb.url } },
  }

  // The packaged icon is the mark the site serves, so the two cannot drift.
  const logo = read('public/favicon.png')
  const instructions = read(`plugins/shared/${skill}`)

  return {
    claude: {
      '.claude-plugin/plugin.json': Buffer.from(`${JSON.stringify(claude, null, 2)}\n`),
      'README.md': read('plugins/claude/README.md'),
      '.claude-plugin/icon.png': logo,
      [skill]: instructions,
    },
    chatgpt: {
      'plugin.json': Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
      'mcp.json': read('plugins/chatgpt/mcp.json'),
      [icon]: logo,
      [skill]: instructions,
    },
  }
}

// Entries are sorted and carry a fixed date, so the same sources always produce the same archive.
export const zip = (files) => {
  const records = [],
    directory = []

  let offset = 0

  for (const [name, data] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const path = Buffer.from(name),
      body = deflateRawSync(data, { level: 9 })

    const fields = Buffer.alloc(26)

    fields.writeUInt16LE(20, 0)
    fields.writeUInt16LE(0x0800, 2)
    fields.writeUInt16LE(8, 4)
    fields.writeUInt16LE(0x21, 8)
    fields.writeUInt32LE(crc32(data), 10)
    fields.writeUInt32LE(body.length, 14)
    fields.writeUInt32LE(data.length, 18)
    fields.writeUInt16LE(path.length, 22)
    const local = Buffer.alloc(4)

    local.writeUInt32LE(0x04034b50)
    const entry = Buffer.alloc(46)

    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    fields.copy(entry, 6)
    entry.writeUInt32LE(offset, 42)
    records.push(local, fields, path, body)
    directory.push(entry, path)
    offset += 30 + path.length + body.length
  }

  const size = directory.reduce((sum, part) => sum + part.length, 0),
    count = directory.length / 2

  const end = Buffer.alloc(22)

  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, ...directory, end])
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = new URL('dist/plugins/', root)

  mkdirSync(out, { recursive: true })
  for (const [platform, files] of Object.entries(packages()))
    writeFileSync(new URL(`emotional-support-screeb-${platform}.zip`, out), zip(files))
  // The directory portals accept the same transparent 512px mark.
  writeFileSync(new URL('screeb-512.png', out), read('public/favicon.png'))
  console.log('Wrote plugin packages to dist/plugins/')
}
