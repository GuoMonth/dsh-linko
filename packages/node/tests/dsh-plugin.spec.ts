import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../src/dsh-plugin.js'
import { createNodeServer } from '../src/server.js'

const tempDirs: string[] = []

async function makeProfileDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'linko-dsh-plugin-'))
  tempDirs.push(dir)
  return dir
}

function createHarnessContext(profileDir: string, withWebServer = false) {
  const ctx = new Context()
  const registered = new Map<string, ToolDefinition>()
  ctx.provide('profileContext', { dir: profileDir } as Context['profileContext'])
  ctx.provide('tools', {
    register(tool: ToolDefinition) {
      registered.set(tool.name, tool)
      return () => {
        registered.delete(tool.name)
      }
    },
  } as unknown as Context['tools'])
  if (withWebServer) {
    ctx.provide('webServer', {} as Context['webServer'])
  }
  return { ctx, registered }
}

function runContext(): ToolRunContext {
  return {
    signal: AbortSignal.timeout(5000),
  } as ToolRunContext
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('dsh-plugin', () => {
  it('starts managed node and inbox web server by default and announces entry via webServer', async () => {
    const profileDir = await makeProfileDir()
    const { ctx, registered } = createHarnessContext(profileDir, true)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    const dispose = await apply(ctx, Config({}))
    try {
      expect(info).not.toHaveBeenCalled()
      expect([...registered.keys()].sort()).toEqual(['linko_draft', 'linko_inbox', 'linko_inspect'])
      const sampleArgs: Record<string, Record<string, unknown>> = {
        linko_inbox: {},
        linko_inspect: { eventId: 'evt:1' },
        linko_draft: { eventId: 'evt:1', body: 'ok' },
      }
      for (const tool of registered.values()) {
        expect(tool.timeoutMs).toBe(10_000)
        expect(tool.isConcurrencySafe?.(sampleArgs[tool.name] ?? {})).toBe(true)
      }

      const entries: WebEntryUrl[] = []
      ctx.emit('webserver/entry-url', 'http://127.0.0.1:3080/', entries)
      expect(entries).toHaveLength(1)
      expect(entries[0]?.label).toBe('Linko inbox')
      expect(entries[0]?.open).toBe(false)

      const inboxTool = registered.get('linko_inbox')
      expect(inboxTool).toBeDefined()
      const listed = await inboxTool?.execute({}, runContext()) as { inboxUrl?: string; events: unknown[] }
      expect(listed.inboxUrl).toBe(entries[0]?.url)
      expect(listed.events).toEqual([])

      const webUrl = new URL(listed.inboxUrl ?? '')
      const apiBase = webUrl.searchParams.get('api') ?? ''
      const health = await fetch(`${apiBase}/v1/health`, { headers: { Origin: webUrl.origin } })
      expect(health.status).toBe(200)
      expect(health.headers.get('access-control-allow-origin')).toBe(webUrl.origin)

      const webProbe = await fetch(webUrl.origin)
      expect([200, 404]).toContain(webProbe.status)
    } finally {
      await dispose()
    }

    expect(registered.size).toBe(0)
    const afterEntries: WebEntryUrl[] = []
    ctx.emit('webserver/entry-url', 'http://127.0.0.1:3080/', afterEntries)
    expect(afterEntries).toEqual([])
  })

  it('supports headless mode (inboxWeb: false) without spawning an inbox web server', async () => {
    const profileDir = await makeProfileDir()
    const { ctx, registered } = createHarnessContext(profileDir, false)
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    const dispose = await apply(ctx, Config({ inboxWeb: false }))
    try {
      expect(info).not.toHaveBeenCalled()
      const inboxTool = registered.get('linko_inbox')
      const listed = await inboxTool?.execute({}, runContext()) as { inboxUrl?: string; events: unknown[] }
      expect(listed).toEqual({ events: [] })
      expect('inboxUrl' in listed).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('connects to an external apiBase in headless mode and leaves the external node running after dispose', async () => {
    const profileDir = await makeProfileDir()
    const external = createNodeServer({ dbPath: ':memory:', allowedOrigins: [], nodeId: 'node:external-unit', peerWss: false })
    external.listen(0, '127.0.0.1')
    await once(external, 'listening')
    const address = external.address()
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address')
    const apiBase = `http://127.0.0.1:${address.port}`

    try {
      const seed = await fetch(`${apiBase}/v1/envelopes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          envelope: {
            kind: 'collaboration.request',
            cover: { title: 'Headless review', preview: 'Check diff', actor: { kind: 'agent-autonomous', id: 'agent:test' } },
            semantic: { intent: 'request', availableActions: ['approve'] },
            policy: { risk: 'low', requiresApproval: true, expiresAt: null },
            inlineBody: 'Please review this diff.',
          },
        }),
      })
      expect(seed.status).toBe(201)
      const { eventId } = await seed.json() as { eventId: string }

      const { ctx, registered } = createHarnessContext(profileDir, false)
      const dispose = await apply(ctx, Config({ apiBase, inboxWeb: false }))
      try {
        const listed = await registered.get('linko_inbox')?.execute({ limit: 5 }, runContext()) as {
          inboxUrl?: string
          events: Array<{ id: string; title: string; kind: string }>
        }
        expect(listed.inboxUrl).toBeUndefined()
        expect(listed.events).toEqual([{ id: eventId, title: 'Headless review', kind: 'collaboration.request' }])

        const inspected = await registered.get('linko_inspect')?.execute({ eventId }, runContext()) as {
          body: string
          truncated: boolean
        }
        expect(inspected.body).toBe('Please review this diff.')
        expect(inspected.truncated).toBe(false)

        const draft = await registered.get('linko_draft')?.execute({ eventId, body: 'Looks good.' }, runContext()) as {
          eventId: string
          title: string
          body: string
          inboxUrl?: string
        }
        expect(draft).toEqual({ eventId, title: 'Re: Headless review', body: 'Looks good.' })
      } finally {
        await dispose()
      }

      const stillUp = await fetch(`${apiBase}/v1/health`)
      expect(stillUp.status).toBe(200)
    } finally {
      const closed = once(external, 'close')
      external.close()
      external.closeAllConnections()
      await closed
    }
  })
})
