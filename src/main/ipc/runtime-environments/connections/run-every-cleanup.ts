/** Runs every cleanup step even when an earlier one throws or rejects; settles once all have, and
 *  rejects with the first failure so the caller can keep owing the cleanup. */
export async function runEveryCleanup(steps: readonly (() => unknown)[]): Promise<void> {
  const settled = await Promise.allSettled(
    steps.map((step) => {
      try {
        return Promise.resolve(step())
      } catch (error) {
        return Promise.reject(error)
      }
    })
  )
  const failure = settled.find((result) => result.status === 'rejected')
  if (failure) {
    throw failure.reason
  }
}

/** Synchronous form: every step runs; the first throw is rethrown after the last step. */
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
