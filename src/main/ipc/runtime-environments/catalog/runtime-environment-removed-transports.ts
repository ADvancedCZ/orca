import { watchRuntimeEnvironmentRegistry } from './runtime-environment-preference'
import { readSavedRuntimeEnvironmentIds } from './runtime-environment-saved-ids'
import { onRuntimeEnvironmentTransportPublished } from '../connections/runtime-environment-transport-publication'
import type * as TransportRetirement from '../connections/runtime-environment-transport-retirement'

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000

export type RemovedRuntimeEnvironmentReconcilerDeps = {
  readSaved: () => Promise<ReadonlySet<string> | null>
  /** Ids holding anything that can dial: sockets, status owners, streams, browser routes. */
  listHeldIds: () => Iterable<string>
  /** Must act synchronously before its first await, so a same-ID re-add, which resolves through a
   *  later registry read, queues behind it. Rejects when any part failed. */
  retire: (environmentId: string) => Promise<void> | void
  /** Runs before each read, so nothing async separates a read's result from the retirement. */
  load?: () => Promise<void>
}

export type RemovedRuntimeEnvironmentReconciler = { request: () => void; stop: () => void }

/** Retires the transports of servers that left the saved list, whoever removed them (Settings,
 *  `orca environment rm`, a script) (#20995), and keeps at it until the list and the held
 *  transports agree. Gone means listed by the last read, still holding a transport, or owed an
 *  earlier failed retirement, and not saved now. An unreadable registry proves nothing: it retires
 *  nothing and reads again on a bounded backoff, as does a failed or incomplete retirement.
 *  Limit, the same as Settings' Remove: retirement is eventual, not a fence. A dial already in
 *  flight when the registry is rewritten can open once more before it is retired. */
export function createRemovedRuntimeEnvironmentReconciler(
  deps: RemovedRuntimeEnvironmentReconcilerDeps
): RemovedRuntimeEnvironmentReconciler {
  let lastSaved: ReadonlySet<string> | null = null
  let owed = new Set<string>()
  let stopped = false
  let running = false
  let requested = false
  let retryMs = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const request = (): void => {
    if (stopped) {
      return
    }
    requested = true
    if (!running) {
      void run()
    }
  }
  const retryLater = (): void => {
    retryMs = Math.min(Math.max(FIRST_RETRY_MS, retryMs * 2), MAX_RETRY_MS)
    clearTimeout(retryTimer)
    retryTimer = setTimeout(request, retryMs)
    retryTimer.unref?.()
  }
  // Returns whether the saved list and held transports now agree.
  const reconcileOnce = async (): Promise<boolean> => {
    await deps.load?.()
    const saved = await deps.readSaved()
    if (stopped || !saved) {
      return stopped
    }
    const removed = new Set<string>()
    for (const environmentId of [...(lastSaved ?? []), ...owed, ...deps.listHeldIds()]) {
      if (!saved.has(environmentId)) {
        removed.add(environmentId)
      }
    }
    lastSaved = saved
    owed = removed
    const settled = await Promise.allSettled(
      [...removed].map(async (environmentId) => {
        try {
          await deps.retire(environmentId)
        } catch (error) {
          console.warn('[runtime-environments] removed server retirement failed:', {
            environmentId,
            error
          })
          throw error
        }
      })
    )
    const held = new Set(deps.listHeldIds())
    // A later read decides whether one still held here was re-added or is still owed.
    owed = new Set(
      [...removed].filter(
        (environmentId, index) => settled[index]?.status === 'rejected' || held.has(environmentId)
      )
    )
    return owed.size === 0
  }
  const run = async (): Promise<void> => {
    running = true
    clearTimeout(retryTimer)
    try {
      while (requested && !stopped) {
        requested = false
        let agreed = false
        try {
          agreed = await reconcileOnce()
        } catch (error) {
          console.warn('[runtime-environments] removed server reconcile failed:', error)
        }
        if (agreed) {
          retryMs = 0
        } else if (!requested && !stopped) {
          retryLater()
        }
      }
    } finally {
      running = false
    }
  }
  // A publication for a server the last read did not list may be a caller that resolved it
  // before its removal; a fresh read decides.
  const stopPublications = onRuntimeEnvironmentTransportPublished((environmentId) => {
    if (!lastSaved?.has(environmentId)) {
      request()
    }
  })
  return {
    request,
    stop: () => {
      stopped = true
      clearTimeout(retryTimer)
      stopPublications()
    }
  }
}

/** Headless hosts register no Settings handlers, so this watch is how they hear a removal. */
export function watchRemovedRuntimeEnvironmentTransports(userDataPath: string): () => void {
  let connections: typeof TransportRetirement | undefined
  const reconciler = createRemovedRuntimeEnvironmentReconciler({
    // Loaded only once the registry changes or a transport publishes, never at startup.
    load: async () => {
      connections ??= await import('../connections/runtime-environment-transport-retirement')
    },
    readSaved: () => readSavedRuntimeEnvironmentIds(userDataPath),
    listHeldIds: () => connections?.listRuntimeEnvironmentTransportIds() ?? [],
    retire: (environmentId) => connections?.retireRemoteRuntimeTransports(environmentId)
  })
  const stopWatch = watchRuntimeEnvironmentRegistry(
    userDataPath,
    reconciler.request,
    'Removed server'
  )
  return () => {
    reconciler.stop()
    stopWatch()
  }
}
