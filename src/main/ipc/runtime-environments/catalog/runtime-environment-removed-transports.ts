import { watchRuntimeEnvironmentRegistry } from './runtime-environment-preference'
import { readSavedRuntimeEnvironmentIds } from './runtime-environment-saved-ids'
import { onRuntimeEnvironmentTransportPublished } from '../connections/runtime-environment-transport-publication'
import {
  hasRetainedCloses,
  onCloseRetained,
  retryRetainedCloses
} from '../connections/run-every-cleanup'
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
  /** Each successful read, in the read's continuation; the one saved-state read of the pass. */
  onSaved?: (saved: ReadonlySet<string>) => void
  /** Runs before each read, so nothing async separates a read's result from the retirement. */
  load?: () => Promise<void>
}

export type RemovedRuntimeEnvironmentReconciler = {
  /** Settles once a pass that began after this call has read and acted. */
  request: () => Promise<void>
  stop: () => void
}

/** Retires the transports of servers that left the saved list, whoever removed them (Settings,
 *  `orca environment rm`, a script) (#20995), and keeps at it until the list and the held
 *  transports agree. Gone means listed by the last read, still holding a transport, or owed an
 *  earlier failed retirement, and not saved now. An unreadable registry proves nothing: it retires
 *  nothing and reads again on a bounded backoff, as does a failed or incomplete retirement, and a
 *  close that threw is retried by identity. A pass starts retirements without waiting for them,
 *  so one slow close never holds back another server's removal.
 *  Limit, the same as Settings' Remove: retirement is eventual, not a fence. A dial already in
 *  flight when the registry is rewritten can open once more before it is retired. */
export function createRemovedRuntimeEnvironmentReconciler(
  deps: RemovedRuntimeEnvironmentReconcilerDeps
): RemovedRuntimeEnvironmentReconciler {
  let lastSaved: ReadonlySet<string> | null = null
  let lastReadFailed = false
  let owed = new Set<string>()
  let retiring = 0
  let stopped = false
  let running = false
  let requested = false
  let waiters: (() => void)[] = []
  let retryMs = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const request = (): Promise<void> => {
    if (stopped) {
      return Promise.resolve()
    }
    requested = true
    const done = new Promise<void>((resolve) => waiters.push(resolve))
    if (!running) {
      void run()
    }
    return done
  }
  // The one recovery timer: armed at most once at a time, so failures that land together advance
  // the backoff once, and reset only when everything owed has converged.
  const scheduleRecovery = (): void => {
    if (stopped || retryTimer) {
      return
    }
    retryMs = Math.min(Math.max(FIRST_RETRY_MS, retryMs * 2), MAX_RETRY_MS)
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void request()
    }, retryMs)
    retryTimer.unref?.()
  }
  const settleRecovery = (): void => {
    if (lastReadFailed || owed.size > 0 || hasRetainedCloses()) {
      scheduleRecovery()
    } else if (retiring === 0) {
      retryMs = 0
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }
  // Settles on its own: a failure, or the server still held afterwards, is owed to a later read.
  const startRetirement = (environmentId: string): void => {
    let settled: Promise<void>
    retiring += 1
    try {
      settled = Promise.resolve(deps.retire(environmentId))
    } catch (error) {
      settled = Promise.reject(error)
    }
    void settled
      .then(
        () => new Set(deps.listHeldIds()).has(environmentId),
        (error: unknown) => {
          console.warn('[runtime-environments] removed server retirement failed:', {
            environmentId,
            error
          })
          return true
        }
      )
      .then((stillOwed) => {
        retiring -= 1
        if (stillOwed) {
          owed.add(environmentId)
        }
        settleRecovery()
      })
  }
  const reconcileOnce = async (): Promise<void> => {
    retryRetainedCloses()
    await deps.load?.()
    const saved = await deps.readSaved()
    lastReadFailed = !saved
    if (stopped || !saved) {
      return
    }
    const removed = new Set<string>()
    for (const environmentId of [...(lastSaved ?? []), ...owed, ...deps.listHeldIds()]) {
      if (!saved.has(environmentId)) {
        removed.add(environmentId)
      }
    }
    lastSaved = saved
    owed = new Set()
    for (const environmentId of removed) {
      startRetirement(environmentId)
    }
    try {
      deps.onSaved?.(saved)
    } catch (error) {
      console.warn('[runtime-environments] removed server state cleanup failed:', error)
    }
  }
  const run = async (): Promise<void> => {
    running = true
    try {
      while (requested && !stopped) {
        requested = false
        const passWaiters = waiters
        waiters = []
        try {
          await reconcileOnce()
        } catch (error) {
          lastReadFailed = true
          console.warn('[runtime-environments] removed server reconcile failed:', error)
        }
        for (const resolve of passWaiters) {
          resolve()
        }
        // Re-scanned after the pass: a close retained by its own retirements counts here.
        settleRecovery()
      }
    } finally {
      running = false
    }
  }
  // A close retained anywhere (a stream, an old socket while a browser release is held) is
  // retried on the recovery timer, not only when some later pass happens to run.
  const stopRetention = onCloseRetained(scheduleRecovery)
  // A publication for a server the last read did not list may be a caller that resolved it
  // before its removal; a fresh read decides.
  const stopPublications = onRuntimeEnvironmentTransportPublished((environmentId) => {
    if (!lastSaved?.has(environmentId)) {
      void request()
    }
  })
  return {
    request,
    stop: () => {
      stopped = true
      clearTimeout(retryTimer)
      stopPublications()
      stopRetention()
      for (const resolve of waiters.splice(0)) {
        resolve()
      }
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
    () => void reconciler.request(),
    'Removed server'
  )
  return () => {
    reconciler.stop()
    stopWatch()
  }
}
