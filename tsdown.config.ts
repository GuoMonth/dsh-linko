import { resolve } from 'node:path'
import { defineConfig, type UserConfig } from 'tsdown'

const root = import.meta.dirname

const nodeShared = {
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  sourcemap: true,
  clean: true,
} satisfies UserConfig

export default defineConfig([
  {
    ...nodeShared,
    name: 'dsh-linko-group',
    cwd: resolve(root, 'packages/group'),
    entry: ['src/index.ts'],
    dts: { sourcemap: true },
  },
  {
    ...nodeShared,
    name: 'dsh-linko-bridge',
    cwd: resolve(root, 'packages/bridge'),
    entry: ['src/index.ts', 'src/cli.ts'],
    dts: { sourcemap: true },
  },
  {
    ...nodeShared,
    name: 'dsh-linko',
    cwd: resolve(root, 'packages/node'),
    entry: ['src/*.ts'],
    unbundle: true,
    dts: { sourcemap: true },
    deps: {
      neverBundle: [/^@deepseek-ai\//],
      onlyBundle: false,
    },
  },
])
