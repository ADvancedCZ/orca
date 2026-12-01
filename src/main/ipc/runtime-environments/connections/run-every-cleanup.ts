/** Runs every step even when an earlier one throws; rethrows the first failure after the last. */
export function runEveryStep(steps: readonly (() => void)[]): void {
  let failed = false
  let failure: unknown
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      if (!failed) {
        failed = true
        failure = error
      }
    }
  }
  if (failed) {
    throw failure
  }
}

const retainedCloses = new Set<() => void>()
const retentionListeners = new Set<() => void>()

/** Hears every newly retained close, wherever it failed, so recovery need not wait for a pass. */
export function onCloseRetained(listener: () => void): () => void {
  retentionListeners.add(listener)
  return () => retentionListeners.delete(listener)
}

export function hasRetainedCloses(): boolean {
  return retainedCloses.size > 0
}

/** Closes now; a close that throws is kept by identity and retried until it succeeds, whatever
 *  later happens to its server id (a same-id re-add must not orphan a still-live old socket). */
export function closeOrRetain(close: () => void): void {
  try {
    close()
  } catch (error) {
    retainedCloses.add(close)
    for (const listener of retentionListeners) {
      listener()
    }
    throw error
  }
}

/** Retries every retained close; true once none is left. */
export function retryRetainedCloses(): boolean {
  // Deleting the current entry while iterating a Set is safe.
  for (const close of retainedCloses) {
    try {
      close()
      retainedCloses.delete(close)
    } catch (error) {
      console.warn('[runtime-environments] retained close failed again:', error)
    }
  }
  return retainedCloses.size === 0
}
