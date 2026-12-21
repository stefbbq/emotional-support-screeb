import { spawnSync } from 'node:child_process'

const date = process.argv[2] ?? new Date().toISOString().slice(0, 10)

if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date)
  throw Error('Use a UTC date in YYYY-MM-DD format.')

const result = spawnSync(
  process.execPath,
  ['node_modules/wrangler/bin/wrangler.js', 'kv', 'key', 'get', `queue:v1:${date}`, '--binding', 'OAUTH_KV', '--remote', '--text'],
  { encoding: 'utf8' },
)

if (result.error) throw result.error

if (result.status !== 0 || !result.stdout.trim()) {
  if (/not found|does not exist|no value/i.test(result.stderr + result.stdout)) console.log('No report available for', date)
  else {
    console.error(result.stderr || 'Could not read the report')
    process.exitCode = 1
  }
} else {
  const row = JSON.parse(result.stdout)

  if (!row) console.log('No report available for', date)
  else console.log(JSON.stringify({ date, ...row }, null, 2))
}
