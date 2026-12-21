import { readdirSync } from 'node:fs'

const BUILD = 'dist'

// The built Worker with the page files Wrangler writes next to it.
export const workerModules = () => [
  { type: 'ESModule', path: `${BUILD}/index.js` },
  ...readdirSync(BUILD)
    .filter((name) => name.endsWith('.html'))
    .map((name) => ({ type: 'Text', path: `${BUILD}/${name}` })),
]
