import { solidStart } from '@solidjs/start/config'
import { defineConfig } from 'vite'
import { nitro } from 'nitro/vite'

import { pageNames, pagePath } from './src/site/names.ts'

export default defineConfig({
  plugins: [solidStart(), nitro()],
  nitro: { prerender: { routes: ['/dashboard/', ...pageNames.map(pagePath)], failOnError: true } },
})
