// Disjoint, reproducible seeds. Each worker gets an independent virtual clock.
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import assert from 'node:assert/strict'

const grids = Number(process.argv[2] ?? 2000)

assert.ok(Number.isSafeInteger(grids) && grids > 0)
const workers = Math.min(grids, 12, availableParallelism())
const size = Math.ceil(grids / workers)

const shard = async (start) => {
  const count = Math.min(size, grids - start + 1)

  const child = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--test',
      '--test-reporter=spec',
      '--test-name-pattern=one approval',
      'tests/queue/synthetic.test.mjs',
    ],
    {
      env: { ...process.env, SCREEB_SEED: String(start), SCREEB_GRIDS: String(count) },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )

  let log = ''

  child.stdout.on('data', (data) => (log += data))

  const code = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })

  const line = log.match(/Grid (\{[^\n]+\})/)

  if (code || !line) throw Error(`Grid shard ${start} failed\n${log}`)
  const result = JSON.parse(line[1])

  assert.equal(result.grids, count)
  return result
}

const results = await Promise.all(Array.from({ length: Math.ceil(grids / size) }, (_, i) => shard(i * size + 1)))
const sum = (k) => results.reduce((n, r) => n + r[k], 0)

assert.equal(sum('slots'), grids * 20)
console.log(
  'Simulated grids',
  grids,
  'slots',
  sum('slots'),
  'maximum shard p95 (ms)',
  Math.max(...results.map((r) => r.p95)),
  'timed calls',
  sum('calls'),
  'stale profiles',
  sum('stale'),
)
