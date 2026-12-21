import { defineConfig } from 'vite'

// The site pages load no client script, so their stylesheet is built on its own, into one file.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: '.output/site',
    rollupOptions: { input: 'src/site/styles.css', output: { assetFileNames: 'screeb.css' } },
  },
})
