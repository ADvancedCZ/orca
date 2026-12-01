import '../../../../shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as SavedIds from './runtime-environment-saved-ids'

type ReadState = {
  settled: number
  failWithout: string | null
  /** Sampled when the fault fires, to prove the server was still held at that read. */
  probe: (() => boolean) | null
  faulted: { settled: number; held: boolean } | null
}
const { getPathMock, reads } = vi.hoisted(() => {
  const readState: ReadState = { settled: 0, failWithout: null, probe: null, faulted: null }
  return { getPathMock: vi.fn(), reads: readState }
})
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: getPathMock },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeAllListeners: vi.fn() }
}))
// Real registry reads; a test can make the next ones fail the way a transient worker error does.
vi.mock('./runtime-environment-saved-ids', async (importOriginal) => {
  const actual = await importOriginal<typeof SavedIds>()
  return {
    readSavedRuntimeEnvironmentIds: (
      ...args: Parameters<typeof actual.readSavedRuntimeEnvironmentIds>
    ) => {
      return actual.readSavedRuntimeEnvironmentIds(...args).then((saved) => {
        reads.settled += 1
        // Fails the first read that sees this server gone, as a transient worker error would.
        if (saved && reads.failWithout !== null && !saved.has(reads.failWithout)) {
          reads.failWithout = null
          reads.faulted = { settled: reads.settled, held: reads.probe?.() ?? false }
          return null
        }
        return saved
      })
    }
  }
})

import { startRemovedServerFixture } from './removed-server-test-fixture'
import {
  createRemovedRuntimeEnvironmentReconciler,
  watchRemovedRuntimeEnvironmentTransports
} from './runtime-environment-removed-transports'

const userDataPath = mkdtempSync(join(tmpdir(), 'orca-removed-headless-'))
getPathMock.mockReturnValue(userDataPath)
let fixture: Awaited<ReturnType<typeof startRemovedServerFixture>>
let stopWatch: (() => void) | undefined

// Settles once a registry read that began after the caller's write has finished.
const afterNextRead = async (before: number): Promise<void> => {
  await vi.waitFor(() => expect(reads.settled).toBeGreaterThan(before), { timeout: 5_000 })
}

beforeAll(async () => {
  fixture = await startRemovedServerFixture(userDataPath)
})
afterEach(() => {
  stopWatch?.()
  reads.failWithout = null
})
afterAll(() => {
  fixture.close()
  rmSync(userDataPath, { recursive: true, force: true })
})

describe('headless serve: a server removed outside the app stops redialing', () => {
  it('retires it after the read that saw the removal failed, with no further write', async () => {
    fixture.save([{ id: fixture.keptId }, { id: 'quiet' }])
    stopWatch = watchRemovedRuntimeEnvironmentTransports(userDataPath)
    fixture.dial('quiet')
    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(true), { timeout: 5_000 })

    reads.failWithout = 'quiet'
    reads.probe = () => fixture.held().has('quiet')
    fixture.save([{ id: fixture.keptId }])

    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(false), { timeout: 5_000 })
    // That read did see the removal and fail while the server was held; a later read retired it.
    expect(reads.faulted?.held).toBe(true)
    expect(reads.settled).toBeGreaterThan(reads.faulted?.settled ?? Infinity)
  })

  it('retires a transport that publishes after the removal scan, with no further write', async () => {
    fixture.save([{ id: fixture.keptId }, { id: 'late' }])
    stopWatch = watchRemovedRuntimeEnvironmentTransports(userDataPath)
    const before = reads.settled
    fixture.save([{ id: fixture.keptId }])
    await afterNextRead(before)

    // A caller that resolved `late` before the write opens its socket only now.
    fixture.dial('late')

    await vi.waitFor(() => expect(fixture.held().has('late')).toBe(false), { timeout: 5_000 })
  })
})

describe('removed-server recovery backoff', () => {
  it('advances once per cycle however many retirements fail together, and keeps retrying', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const readAt: number[] = []
    const reconciler = createRemovedRuntimeEnvironmentReconciler({
      readSaved: async () => {
        readAt.push(Date.now())
        return new Set<string>()
      },
      listHeldIds: () => ['a', 'b'],
      retire: () => Promise.reject(new Error('close failed'))
    })
    const startedAt = Date.now()

    void reconciler.request()
    await vi.advanceTimersByTimeAsync(7_000)

    expect(readAt.map((at) => at - startedAt)).toEqual([0, 1_000, 3_000, 7_000])
    reconciler.stop()
    warn.mockRestore()
    vi.useRealTimers()
  })
})
