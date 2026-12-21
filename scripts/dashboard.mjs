import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'

for (const args of [
  ['../node_modules/typescript/bin/tsc', '--noEmit'],
  ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
  ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.site.config.ts', '--logLevel', 'warn'],
]) {
  const result = spawnSync(process.execPath, args, { cwd: 'dashboard', stdio: 'inherit' })

  if (result.status !== 0) process.exit(result.status ?? 1)
}

const source = 'dashboard/.output/public'
const pages = 'src/interfaces/http/pages'
const HYDRATION_MARKER = /<!--[$/]-->/g

if (!existsSync(`${source}/dashboard/index.html`) || !existsSync(`${source}/_build/assets`) || !existsSync(`${source}/site`))
  throw Error('Missing SolidStart output')
mkdirSync('public/dashboard', { recursive: true })
copyFileSync(`${source}/dashboard/index.html`, 'public/dashboard/index.html')
copyFileSync('dashboard/node_modules/@fontsource-variable/inter/LICENSE', 'public/dashboard/Inter-LICENSE.txt')
// Only the ignored build output is replaced. All other Screeb assets remain in place.
rmSync('public/_build', { recursive: true, force: true })
cpSync(`${source}/_build`, 'public/_build', { recursive: true })

// The Worker bundles the site pages and fills them in for each response, so they stay out of the public folder.
rmSync(pages, { recursive: true, force: true })
mkdirSync(pages, { recursive: true })

for (const name of readdirSync(`${source}/site`)) {
  // Solid marks where a client script would take over. These pages have none.
  const html = readFileSync(`${source}/site/${name}/index.html`, 'utf8').replaceAll(HYDRATION_MARKER, '')

  writeFileSync(`${pages}/${name}.html`, html)
}

copyFileSync('dashboard/.output/site/screeb.css', 'public/assets/screeb.css')
