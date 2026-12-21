import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import catalog from '../src/domain/inventory/catalog.json' with { type: 'json' }

const classes = ['Titan', 'Hunter', 'Warlock']
const elements = ['Solar', 'Arc', 'Void', 'Stasis', 'Strand', 'Prismatic']
const file = 'src/domain/builds/library.json'

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24)

export const compile = (feeds, previous = [], manifest = catalog, approve = false) => {
  if (!feeds.length || previous.some((r) => !feeds.flat().some((f) => [f.className, f.element, f.exotic].join('/') === r.key)))
    throw Error('Incomplete feed. Keeping prior library.')

  const review = [],
    entries = new Map(),
    gear = Object.entries(manifest.gear)

  const plugs = new Map()

  for (const [hash, [name, , effect, category]] of Object.entries(manifest.plugs))
    if (category && name) plugs.set(`${category}|${name}`, [hash, effect])

  for (const feed of feeds)
    for (const row of feed) {
      const { className, element, role, exotic, trigger, core, loop, weapon } = row
      const key = [className, element, exotic].join('/')

      if (entries.has(key)) {
        if (entries.get(key).recipe !== digest(row)) review.push({ key, reason: 'Conflicting variant' })
        continue
      }

      const old = previous.find((e) => e.key === key)
      const [hash, item] = gear.find(([, r]) => r[0] === exotic && r[4] === 'Exotic' && classes[r[5]] === className) ?? []
      const intrinsic = manifest.plugs[item?.[8]]?.[2]
      const school = element === 'Prismatic' ? 'prism' : element.toLowerCase()

      const abilities = core.map(
        (n) =>
          [...plugs].find(([k]) =>
            [className.toLowerCase(), 'shared'].some((c) => k.startsWith(`${c}.${school}.`) && k.endsWith(`|${n}`)),
          )?.[1],
      )

      const mechanics = digest([intrinsic, abilities])

      if (
        !hash ||
        !trigger ||
        !intrinsic?.toLowerCase().includes(trigger.toLowerCase()) ||
        !core.length ||
        abilities.some((a) => !a) ||
        !loop ||
        !role
      ) {
        review.push({ key, reason: 'Missing gear, activation or ability' })
        continue
      }

      if (!approve && (!old || old.mechanics !== mechanics || old.recipe !== digest(row))) {
        review.push({ key, reason: !old ? 'New interaction' : old.mechanics !== mechanics ? 'Game mechanics changed' : 'Recipe changed' })
        if (old?.mechanics === mechanics) entries.set(key, old)
        continue
      }

      const fallback = weapon
        ? `Keep a ${weapon} weapon. Try another strategy if unavailable.`
        : 'Substitute compatible weapons or Legendary pieces. Keep the Exotic and required abilities.'

      entries.set(key, {
        fallback,
        key,
        className,
        element,
        role,
        exotic,
        trigger,
        core,
        loop,
        weapon,
        source: `https://www.light.gg/db/items/${hash}/`,
        intrinsic: item[8],
        mechanics,
        recipe: digest(row),
      })
    }

  const rows = [...entries.values()]

  const coverage = classes.flatMap((c) =>
    elements.map((e) => {
      const group = rows.filter((r) => r.className === c && r.element === e)
      const roles = new Set(group.map((r) => r.role))

      return { group: `${c} ${e}`, count: group.length, pass: group.length >= 4 && roles.has('pvp') && roles.size >= 3 }
    }),
  )

  return { library: { version: manifest.version, rows }, review, coverage }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).rows : []

  const feeds = readdirSync('strategies')
    .filter((n) => n.endsWith('.json'))
    .sort()
    .map((n) => JSON.parse(readFileSync(`strategies/${n}`, 'utf8')))

  const { library, review, coverage } = compile(feeds, previous, catalog, process.argv.includes('--reviewed'))

  console.table(coverage)
  if (review.length) console.warn(JSON.stringify(review))
  if (coverage.some((g) => !g.pass) || review.length) throw Error('Strategy review required. Published library unchanged.')
  const output = `{"version":"${library.version}","rows":[\n${library.rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`

  if (process.argv.includes('--publish')) {
    writeFileSync(`${file}.tmp`, output)
    renameSync(`${file}.tmp`, file)
  } else if (readFileSync(file, 'utf8').replaceAll('\r', '') !== output) throw Error('Regenerate the library.')
}
