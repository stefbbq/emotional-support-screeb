import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { inflateRawSync } from 'node:zlib'

import { packages, zip } from '../../scripts/packagePlugins.mjs'
import { toolNames } from '../../src/application/usage/calls.ts'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const manifest = JSON.parse(read('plugins/chatgpt/plugin.json'))
const connection = JSON.parse(read('plugins/chatgpt/mcp.json')).mcpServers.screeb
const listing = manifest.extensions['com.openai']

const unzip = (archive) => {
  const end = archive.length - 22,
    files = {}

  assert.equal(archive.readUInt32LE(end), 0x06054b50)
  let at = archive.readUInt32LE(end + 16)

  for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50)

    const packed = archive.readUInt32LE(at + 20),
      length = archive.readUInt16LE(at + 28),
      local = archive.readUInt32LE(at + 42)

    const name = archive.toString('utf8', at + 46, at + 46 + length)

    assert.equal(archive.readUInt32LE(local), 0x04034b50)
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28)

    files[name] = inflateRawSync(archive.subarray(start, start + packed))
    at += 46 + length
  }

  return files
}

test('plugin review cases and the shared skill only name published tools', () => {
  const cases = listing.review.test_cases
  const triggered = [...cases.positive, ...cases.negative].flatMap((entry) => entry.tools_triggered?.split(', ') ?? [])

  assert.ok(triggered.length)
  for (const name of triggered) assert.ok(toolNames.includes(name), name)

  const mentioned = [read('plugins/shared/skills/destiny-loadouts/SKILL.md'), read('plugins/claude/README.md')].flatMap((text) =>
    [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]),
  )

  assert.ok(mentioned.length)
  for (const name of mentioned) assert.ok(toolNames.includes(name), name)
})

test('every plugin link points at the one hosted server and its fixed OAuth paths', () => {
  const origin = new URL(connection.url).origin,
    auth = connection.extensions['com.openai'].auth

  assert.deepEqual(
    [connection.url, auth.authorizationUrl, auth.tokenUrl, auth.registrationUrl].map((url) => url.slice(origin.length)),
    ['/mcp', '/authorize', '/token', '/register'],
  )
  const { interface: shown, review } = listing

  for (const url of [
    manifest.homepage,
    shown.websiteURL,
    shown.supportURL,
    shown.termsOfServiceURL,
    shown.privacyPolicyURL,
    review.demo_recording_url,
  ])
    assert.equal(new URL(url).origin, origin, url)
  assert.ok(readFileSync(new URL(`../../public${new URL(review.demo_recording_url).pathname}`, import.meta.url)).length)
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
})

test('both packages carry the same skill and site icon, and the Claude manifest follows the listing', () => {
  const built = packages()

  assert.deepEqual(Object.keys(built.chatgpt).sort(), ['assets/screeb.svg', 'mcp.json', 'plugin.json', 'skills/destiny-loadouts/SKILL.md'])
  assert.deepEqual(Object.keys(built.claude).sort(), [
    '.claude-plugin/plugin.json',
    'README.md',
    'assets/screeb.svg',
    'skills/destiny-loadouts/SKILL.md',
  ])
  for (const shared of ['assets/screeb.svg', 'skills/destiny-loadouts/SKILL.md'])
    assert.deepEqual(built.claude[shared], built.chatgpt[shared])
  assert.deepEqual(built.chatgpt['assets/screeb.svg'], readFileSync(new URL('../../public/assets/screeb.svg', import.meta.url)))
  const claude = JSON.parse(built.claude['.claude-plugin/plugin.json'])

  assert.equal(claude.version, manifest.version)
  assert.equal(claude.icon, './assets/screeb.svg')
  assert.deepEqual(claude.mcpServers, { screeb: { type: 'http', url: connection.url } })
  assert.equal(claude.privacyPolicyUrl, listing.interface.privacyPolicyURL)
})

test('a package archive is reproducible and unpacks to the files it was given', () => {
  const { claude } = packages(),
    archive = zip(claude)

  assert.deepEqual(archive, zip(Object.fromEntries(Object.entries(claude).reverse())))
  const files = unzip(archive)

  assert.deepEqual(Object.keys(files), Object.keys(claude).sort())
  for (const [name, data] of Object.entries(claude)) assert.deepEqual(files[name], data)
})
