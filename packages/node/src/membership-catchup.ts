import { MEMBERSHIP_PAGE_BYTES } from './group-membership.js'
import type { MlsRuntime } from './mls-runtime.js'
import { GROUP_COMMITS_PATH, postPairedJson } from './peer-transport.js'
import type { NodeStore } from './store.js'

const POLL_MS = 2_000
const MAX_RETRY_MS = 30_000

export function startMembershipCatchup(store: NodeStore, mls?: MlsRuntime): () => void {
  const sources = new Map(store.groups.sources().map(({ groupId, peerId }) => [groupId, peerId]))
  const mlsGroups = new Set(mls ? store.groups.mlsCatchupGroups().map(({ groupId }) => groupId) : [])
  const targets = [...new Set([...sources.keys(), ...mlsGroups])].map(groupId => ({
    groupId, peerId: sources.get(groupId), mls: mlsGroups.has(groupId) ? mls : undefined,
    settledMlsHead: null as string | null, due: 0, failures: 0,
  }))
  if (targets.length === 0) return () => {}

  const shutdown = new AbortController()
  let running = false
  let offset = 0
  const tick = async () => {
    if (running || shutdown.signal.aborted || store.isClosed) return
    const now = performance.now()
    for (let checked = 0; checked < targets.length; checked++) {
      const target = targets[offset]
      offset = (offset + 1) % targets.length
      if (!target || target.due > now) continue
      const cursor = store.groups.cursor(target.groupId)
      if (!cursor) continue
      running = true
      try {
        try {
          if (target.peerId !== undefined) {
            const result = await postPairedJson(
              store.peer(target.peerId),
              GROUP_COMMITS_PATH,
              cursor,
              shutdown.signal,
              MEMBERSHIP_PAGE_BYTES,
            )
            if (!store.isClosed && !shutdown.signal.aborted) store.groups.applyPage(cursor, result)
          }
        } finally {
          if (target.mls && !store.isClosed && !shutdown.signal.aborted) {
            target.settledMlsHead = await target.mls.catchUp(store, target.groupId, target.settledMlsHead, shutdown.signal)
          }
        }
        target.failures = 0
      } catch (error) {
        if (!shutdown.signal.aborted && target.failures === 0) {
          console.warn('Membership catch-up failed', error instanceof Error ? error.message : error)
        }
        target.failures = Math.min(4, target.failures + 1)
      } finally {
        target.due = performance.now() + Math.min(MAX_RETRY_MS, POLL_MS * 2 ** target.failures)
        running = false
      }
      return
    }
  }
  const timer = setInterval(() => { void tick() }, 250)
  void tick()
  return () => {
    clearInterval(timer)
    shutdown.abort()
  }
}
