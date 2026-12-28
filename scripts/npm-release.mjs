import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const destination = resolve(process.argv[3] ?? join(root, 'build/npm'))
const registry = 'https://registry.npmjs.org/'
const packages = ['group', 'bridge', 'web', 'node'].map((kind) => {
  const directory = join(root, 'packages', kind)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const { name, version } = manifest
  assert.equal(name, kind === 'node' ? 'dsh-linko' : 'dsh-linko-' + kind)
  assert.ok(version && !manifest.private)
  return { kind, name, version, directory, archive: join(destination, `${name}-${version}.tgz`) }
})
assert.equal(new Set(packages.map(({ version }) => version)).size, 1, 'Package versions must match')

function pack() {
  for (const task of ['node:build', 'web:build']) {
    execFileSync('pnpm', [task], { cwd: root, stdio: 'inherit' })
  }
  mkdirSync(destination, { recursive: true })
  for (const { directory, archive } of packages) {
    execFileSync('pnpm', ['pack', '--silent', '--out', archive], { cwd: directory, stdio: 'inherit' })
  }
}

async function start(command, args, prefix, directory, env, children) {
  const child = spawn(command, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(child)
  const output = createInterface({ input: child.stdout })
  const signal = AbortSignal.timeout(10_000)
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal }),
      once(child, 'exit', { signal }).then(([code]) => {
        throw new Error(command + ' exited during startup with code ' + code)
      }),
    ])
    assert.ok(line.startsWith(prefix), line)
    return new URL(line.slice(prefix.length)).origin
  } finally {
    output.close()
  }
}

async function stop(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const finished = once(child, 'exit')
  child.kill('SIGTERM')
  const force = setTimeout(() => child.kill('SIGKILL'), 5000)
  try {
    await finished
  } finally {
    clearTimeout(force)
  }
}

async function read(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200, url)
  return response
}

async function waitForRegistry() {
  const deadline = Date.now() + 60_000
  for (const { name, version } of packages) {
    const url = new URL(encodeURIComponent(name) + '/' + version, registry)
    for (;;) {
      const response = await fetch(url, {
        headers: { 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(10_000),
      })
      if (response.status === 200) break
      assert.ok(Date.now() < deadline, `Timed out waiting for ${name}@${version} on npm (HTTP ${response.status})`)
      await delay(2000)
    }
  }
}

async function smoke(fromRegistry) {
  if (fromRegistry) await waitForRegistry()
  const directory = mkdtempSync(join(tmpdir(), 'linko-npm-install-'))
  const children = []
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ private: true }))
    const install = fromRegistry
      ? packages.filter(({ kind }) => kind !== 'group').map(({ name, version }) => name + '@' + version)
      : packages.map(({ archive }) => archive)
    execFileSync('npm', ['install', '--registry', registry, '--engine-strict', '--ignore-scripts', '--no-audit',
      '--no-fund', '--no-package-lock', ...install], { cwd: directory, stdio: 'inherit', timeout: 120_000 })
    for (const { kind, name, version } of packages) {
      const path = join(directory, 'node_modules', name)
      const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
      assert.equal(manifest.version, version)
      accessSync(join(path, 'LICENSE'))
      if (kind === 'group' || kind === 'bridge') {
        assert.equal(manifest.exports['.'].types, './dist/index.d.ts')
        accessSync(join(path, 'dist/index.d.ts'))
      }
      if (kind === 'node') {
        for (const dependency of packages.filter(entry => entry.kind !== 'node')) {
          assert.equal(manifest.dependencies[dependency.name], dependency.version)
        }
        accessSync(join(path, manifest.dsh.bundle.patch))
        accessSync(join(path, manifest.main))
      }
    }
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from "node:assert/strict";
      import { applyCommits } from "dsh-linko-group";
      import { createDshCompanionBridge } from "dsh-linko-bridge";
      assert.equal(typeof applyCommits, "function");
      assert.equal(typeof createDshCompanionBridge, "function");
    `], { cwd: directory, stdio: 'inherit' })

    const bins = join(directory, 'node_modules/.bin')
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LINKO_')))
    const web = await start(join(bins, 'linko-web'), ['--port', '0'], 'Linko inbox preview: ', directory, env, children)
    const node = await start(join(bins, 'linko-node'), ['0'], 'Linko local API listening on ', directory, {
      ...env, LINKO_DB: ':memory:', LINKO_NODE_ID: 'npm-smoke', LINKO_ALLOWED_ORIGINS: web,
    }, children)
    assert.equal((await (await read(node + '/v1/health')).json()).nodeId, 'npm-smoke')
    assert.match(await (await read(web + '/')).text(), /app\.js/)
    assert.match((await read(web + '/app.js')).headers.get('content-type'), /javascript/)

    const callBridge = (verb, input) => JSON.parse(execFileSync(join(bins, 'linko-dsh'),
      [verb, '--base-url', node, JSON.stringify(input)], { cwd: directory, env, encoding: 'utf8', timeout: 10_000 }))
    const sent = callBridge('ask', { title: 'npm install smoke', body: 'Check the installed CLI', agentId: 'agent:npm' })
    assert.match(sent.eventId, /^sha256:/)
    assert.deepEqual(callBridge('inbox', {}).events.map(({ id }) => id), [sent.eventId])
    const page = await read(node + '/v1/sync?wait=0', { Origin: web })
    assert.equal(page.headers.get('access-control-allow-origin'), web)
    assert.deepEqual((await page.json()).events.map(({ eventId }) => eventId), [sent.eventId])
    console.log('npm install smoke passed on ' + process.version)
  } finally {
    await Promise.all(children.map(stop))
    rmSync(directory, { recursive: true, force: true })
  }
}

async function publish() {
  assert.match(packages[0].version, /^\d+\.\d+\.\d+-alpha\.\d+$/)
  const market = process.env.LINKO_MARKET === 'true'
  for (const { archive } of packages) accessSync(archive)
  for (const { kind, name, version, archive } of packages) {
    const spec = name + '@' + version
    const tag = market && kind === 'node' ? 'latest' : 'alpha'
    const url = new URL(encodeURIComponent(name) + '/' + version, registry)
    const existing = await fetch(url, {
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(10_000),
    })
    if (existing.status === 200) {
      const metadata = await existing.json()
      const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
      assert.equal(metadata.dist?.integrity, integrity, spec + ' already exists with different bytes')
      console.log(spec + ' already published with the same integrity')
      if (tag === 'latest') {
        const distTagsUrl = new URL('-/package/' + encodeURIComponent(name) + '/dist-tags', registry)
        const distTagsResponse = await fetch(distTagsUrl, {
          headers: { 'cache-control': 'no-cache' },
          signal: AbortSignal.timeout(10_000),
        })
        assert.equal(distTagsResponse.status, 200, 'Checking npm dist-tags for ' + name)
        const distTags = await distTagsResponse.json()
        assert.equal(
          distTags.latest,
          version,
          `${spec} is already published without the latest tag; promote it with npm dist-tag add ${spec} latest or auth=bootstrap-token`,
        )
      }
      continue
    }
    assert.equal(existing.status, 404, 'Checking npm for ' + spec)
    const args = ['publish', archive, '--registry', registry, '--access', 'public', '--tag', tag, '--ignore-scripts']
    if (process.env.GITHUB_ACTIONS === 'true') args.push('--provenance')
    execFileSync('npm', args, { cwd: root, stdio: 'inherit', timeout: 120_000 })
  }
}

function promoteMarket() {
  const plugin = packages.find(({ kind }) => kind === 'node')
  const auth = process.env.NODE_AUTH_TOKEN
  assert.ok(auth, 'Promoting the Market tag requires an npm token with write access to dsh-linko')
  execFileSync('npm', ['dist-tag', 'add', `${plugin.name}@${plugin.version}`, 'latest', '--registry', registry],
    { cwd: root, stdio: 'inherit', timeout: 120_000 })
}

switch (process.argv[2]) {
  case 'pack': pack(); break
  case 'smoke': await smoke(false); break
  case 'smoke-registry': await smoke(true); break
  case 'publish': await publish(); break
  case 'promote-market': promoteMarket(); break
  default: throw new Error('Expected pack, smoke, smoke-registry, publish, or promote-market')
}
