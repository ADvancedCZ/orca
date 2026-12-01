import '../../../../shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as SavedIds from './runtime-environment-saved-ids'

const { getPathMock, reads } = vi.hoisted(() => ({
  getPathMock: vi.fn(),
  reads: { count: 0, failNext: 0 }
}))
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
      reads.count += 1
      if (reads.failNext > 0) {
        reads.failNext -= 1
        return Promise.resolve(null)
      }
      return actual.readSavedRuntimeEnvironmentIds(...args)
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

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
// The registry watch coalesces events for 200 ms before it reads.
const afterWatchPass = async (): Promise<void> => {
  const before = reads.count
  await vi.waitFor(() => expect(reads.count).toBeGreaterThan(before), { timeout: 5_000 })
  await settle(300)
}

beforeAll(async () => {
  fixture = await startRemovedServerFixture(userDataPath)
})
afterEach(() => {
  stopWatch?.()
  reads.failNext = 0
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
    await settle(500)
    expect(fixture.held().has('quiet')).toBe(true)

    reads.failNext = 1
    fixture.save([{ id: fixture.keptId }])

    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(false), { timeout: 5_000 })
  })

  it('retires a transport that publishes after the removal scan, with no further write', async () => {
    fixture.save([{ id: fixture.keptId }, { id: 'late' }])
    stopWatch = watchRemovedRuntimeEnvironmentTransports(userDataPath)
    fixture.save([{ id: fixture.keptId }])
    await afterWatchPass()

    // A caller that resolved `late` before the write opens its socket only now.
    fixture.dial('late')

    await vi.waitFor(() => expect(fixture.held().has('late')).toBe(false), { timeout: 5_000 })
  })

  it('keeps the transport of a server re-added under the same id', async () => {
    fixture.save([{ id: fixture.keptId }, { id: 'same' }])
    stopWatch = watchRemovedRuntimeEnvironmentTransports(userDataPath)
    fixture.dial('same')
    fixture.save([{ id: fixture.keptId }])
    await vi.waitFor(() => expect(fixture.held().has('same')).toBe(false), { timeout: 5_000 })

    fixture.save([{ id: fixture.keptId }, { id: 'same', pairingRevision: 2 }])
    await afterWatchPass()
    fixture.dial('same')
    // Past the first backoff retry, so any retirement still owed for the old one has run.
    await settle(1_500)

    expect(fixture.held().has('same')).toBe(true)
  })
})

describe('createRemovedRuntimeEnvironmentReconciler', () => {
  it('owes a failed retirement and retries it on a backoff with no further request', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const held = new Set(['gone', 'sibling'])
    const retire = vi.fn((environmentId: string) => {
      if (environmentId === 'gone' && retire.mock.calls.length === 1) {
        throw new Error('close failed')
      }
      held.delete(environmentId)
    })
    const reconciler = createRemovedRuntimeEnvironmentReconciler({
      readSaved: async () => new Set<string>(),
      listHeldIds: () => held,
      retire
    })

    reconciler.request()
    await vi.advanceTimersByTimeAsync(0)
    expect(held).toEqual(new Set(['gone']))
    await vi.advanceTimersByTimeAsync(1_000)

    expect(held.size).toBe(0)
    reconciler.stop()
    warn.mockRestore()
    vi.useRealTimers()
  })

  it('retires nothing once stopped, even when its read was already in flight', async () => {
    let finishRead: (saved: Set<string>) => void = () => {}
    const retire = vi.fn()
    const reconciler = createRemovedRuntimeEnvironmentReconciler({
      readSaved: () => new Promise((resolve) => (finishRead = resolve)),
      listHeldIds: () => ['gone'],
      retire
    })

    reconciler.request()
    await settle(0)
    reconciler.stop()
    finishRead(new Set())
    await settle(0)

    expect(retire).not.toHaveBeenCalled()
  })
})
