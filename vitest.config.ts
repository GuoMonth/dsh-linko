import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      'dsh-linko-bridge': fileURLToPath(new URL('./packages/bridge/src/index.ts', import.meta.url)),
      'dsh-linko-group': fileURLToPath(new URL('./packages/group/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/*/tests/**/*.spec.ts', 'scripts/**/*.spec.ts'],
    pool: 'forks',
  },
})
