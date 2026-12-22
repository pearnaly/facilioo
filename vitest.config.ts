import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Node children spawned by tests get the same fetch tripwire as the tests themselves.
const preload = new URL('./scripts/test/no-network-preload.mjs', import.meta.url).href;
const nodeOptions = [process.env.NODE_OPTIONS, `--import ${preload}`].filter(Boolean).join(' ');

export default defineConfig({
  resolve: {
    alias: {
      '@pearnaly/facilioo': fileURLToPath(
        new URL('./packages/client/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    setupFiles: ['./vitest.setup.ts'],
    env: { NODE_OPTIONS: nodeOptions },
    include: ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.mjs'],
  },
});
