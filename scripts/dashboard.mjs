import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'

for (const args of [
  ['../node_modules/typescript/bin/tsc', '--noEmit'],
  ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
]) {
  const result = spawnSync(process.execPath, args, { cwd: 'dashboard', stdio: 'inherit' })

  if (result.status !== 0) process.exit(result.status ?? 1)
}

const source = 'dashboard/.output/public'

if (!existsSync(`${source}/dashboard/index.html`) || !existsSync(`${source}/_build/assets`)) throw Error('Missing SolidStart output')
mkdirSync('public/dashboard', { recursive: true })
copyFileSync(`${source}/dashboard/index.html`, 'public/dashboard/index.html')
copyFileSync('dashboard/node_modules/@fontsource-variable/inter/LICENSE', 'public/dashboard/Inter-LICENSE.txt')
// Only the ignored build output is replaced. All other Screeb assets remain in place.
rmSync('public/_build', { recursive: true, force: true })
cpSync(`${source}/_build`, 'public/_build', { recursive: true })
