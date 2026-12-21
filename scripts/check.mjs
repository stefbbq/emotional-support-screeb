import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const worker = 'node_modules/wrangler/bin/wrangler.js'

const mode = process.argv[2]

if (mode && !['deploy', 'soak', 'coverage'].includes(mode)) throw Error('Unknown check mode')

const primary =
  mode === 'deploy' && readFileSync('wrangler.jsonc', 'utf8').includes('https://emotional-support-screeb.stefbbq.workers.dev/mcp')

if (primary && !process.env.SCREEB_REVIEW_PASSWORD && !existsSync('.local/reviewer-password.txt'))
  throw Error('Set SCREEB_REVIEW_PASSWORD for post-deployment demo checks.')

const run = (args, env = {}) => {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, ...env } })

  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (mode !== 'soak') {
  run(['scripts/strategies.mjs'])
  run(['node_modules/typescript/bin/tsc', '--noEmit'])
  run(['node_modules/eslint/bin/eslint.js', '.', '--quiet'])
  run(['scripts/dashboard.mjs'])
  run([worker, 'deploy', '--dry-run', '--outdir', 'dist'])
  run([
    '--experimental-transform-types',
    '--test',
    '--experimental-test-coverage',
    '--test-coverage-include=src/**/*.ts',
    '--test-coverage-lines=80',
    '--test-coverage-branches=75',
    '--test-coverage-functions=80',
    'tests/**/*.test.mjs',
  ])
  if (mode === 'coverage') process.exit(0)
}

run(['--experimental-transform-types', '--test', 'tests/queue/synthetic.test.mjs'], {
  SCREEB_SEEDS: '2000',
  SCREEB_SEED: '1',
  SCREEB_GRIDS: '16',
})

if (mode === 'deploy') {
  if (primary) run(['scripts/chatgptEvaluation.mjs'])
  run([worker, 'deploy'])

  if (!primary) {
    console.log('Self-hosted Worker published. The hosted reviewer check is restricted to the primary site.')
    process.exit(0)
  }

  console.log('Published. Checking the hosted reviewer account.')
  run(['tests/hosted/smoke.mjs'])
}
