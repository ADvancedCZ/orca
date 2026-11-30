import { watchRuntimeEnvironmentRegistry } from './runtime-environment-preference'
import { readSavedRuntimeEnvironmentIds } from './runtime-environment-saved-ids'
import type * as TransportRetirement from '../connections/runtime-environment-transport-retirement'

type RetireTransports = (environmentId: string) => Promise<void> | void

/** Feeds each saved-server read in; retires the transports of every server that left the list,
 *  whoever removed it (Settings, `orca environment rm`, a script) (#20995). Gone means listed by
 *  the last read or still holding a transport, and not saved now. An unreadable registry (null)
 *  proves nothing, so it retires nothing and keeps the last read.
 *  Limit, the same as Settings' Remove: retirement is eventual, not a fence. A dial already in
 *  flight when the registry is rewritten can open once more, and a caller that resolved the server
 *  before the write but creates its transport after this read keeps that transport, retries
 *  included, until the next registry change or restart. Later callers cannot resolve the server. */
export function createRemovedRuntimeEnvironmentTransportRetirement(
  retire: RetireTransports
): (saved: ReadonlySet<string> | null, heldIds: Iterable<string>) => void {
  let lastSaved: ReadonlySet<string> = new Set()
  return (saved, heldIds) => {
    if (!saved) {
      return
    }
    const removed = new Set<string>()
    for (const environmentId of [...lastSaved, ...heldIds]) {
      if (!saved.has(environmentId)) {
        removed.add(environmentId)
      }
    }
    lastSaved = saved
    for (const environmentId of removed) {
      // One server's failed retirement must not leave the others redialing.
      const warn = (error: unknown): void =>
        console.warn('[runtime-environments] removed server transport retirement failed:', {
          environmentId,
          error
        })
      try {
        void Promise.resolve(retire(environmentId)).catch(warn)
      } catch (error) {
        warn(error)
      }
    }
  }
}

/** Headless hosts register no Settings handlers, so this watch is how they hear a removal. */
export function watchRemovedRuntimeEnvironmentTransports(userDataPath: string): () => void {
  let connections: typeof TransportRetirement | undefined
  const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement((environmentId) =>
    connections?.retireRemoteRuntimeTransports(environmentId)
  )
  let stopped = false
  let reading = false
  let changedWhileReading = false
  const reconcile = async (): Promise<void> => {
    if (reading) {
      changedWhileReading = true
      return
    }
    reading = true
    try {
      do {
        changedWhileReading = false
        const saved = await readSavedRuntimeEnvironmentIds(userDataPath)
        // Loaded only once the registry changes; startup with no removal never loads it.
        connections ??= await import('../connections/runtime-environment-transport-retirement')
        if (stopped) {
          return
        }
        retireRemoved(saved, connections.listRuntimeEnvironmentTransportIds())
      } while (changedWhileReading && !stopped)
    } catch (error) {
      console.warn('[runtime-environments] removed server watch failed:', error)
    } finally {
      reading = false
    }
  }
  const stopWatch = watchRuntimeEnvironmentRegistry(
    userDataPath,
    () => void reconcile(),
    'Removed server'
  )
  return () => {
    stopped = true
    stopWatch()
  }
}
