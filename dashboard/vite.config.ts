import { solidStart } from '@solidjs/start/config';
import { defineConfig } from 'vite';
import { nitro } from 'nitro/vite';

export default defineConfig({
  plugins: [solidStart(), nitro()],
  nitro: { prerender: { routes: ['/dashboard/'], failOnError: true } }
});
