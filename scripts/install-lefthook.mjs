#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.env.CI || process.env.LEFTHOOK === '0') {
  process.exit(0)
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gitCheck = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
})

if (gitCheck.status !== 0 || gitCheck.stdout.trim() !== 'true') {
  process.exit(0)
}

const binName = process.platform === 'win32' ? 'lefthook.cmd' : 'lefthook'
const lefthookBin = join(root, 'node_modules', '.bin', binName)
if (!existsSync(lefthookBin)) {
  process.exit(0)
}

const install = spawnSync(lefthookBin, ['install'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})

process.exit(install.status ?? 1)
