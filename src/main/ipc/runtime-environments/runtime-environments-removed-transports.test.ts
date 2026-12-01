import '../../../shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import type * as SavedIds from './catalog/runtime-environment-saved-ids'
import type { Store } from '../../persistence/loading-store/store'

type FakeBrowserHosts = {
  closed: string[]
  published: string[]
  /** `start:<id>@<rev>` or `close:<id>@<rev>` held until the test releases it. */
  gates: Map<string, Promise<void>>
  start: (environmentId: string, pairingRevision: number) => Promise<void>
}
const { getPathMock, reads, browserHosts } = vi.hoisted(() => {
  const hosts: FakeBrowserHosts = {
    closed: [],
    published: [],
    gates: new Map(),
    start: async () => {}
  }
  const readState: {
    count: number
    settled: number
    failWithout: string | null
    /** Sampled when the fault fires, to prove the server was still held at that read. */
    probe: (() => boolean) | null
    faulted: { settled: number; held: boolean } | null
    gate: Promise<void> | null
  } = { count: 0, settled: 0, failWithout: null, probe: null, faulted: null, gate: null }
  return { getPathMock: vi.fn(), reads: readState, browserHosts: hosts }
})
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: getPathMock },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeAllListeners: vi.fn() }
}))
vi.mock('./catalog/runtime-environment-saved-ids', async (importOriginal) => {
  const actual = await importOriginal<typeof SavedIds>()
  return {
    readSavedRuntimeEnvironmentIds: (
      ...args: Parameters<typeof actual.readSavedRuntimeEnvironmentIds>
    ) => {
      reads.count += 1
      const gate = reads.gate ?? Promise.resolve()
      return gate
        .then(() => actual.readSavedRuntimeEnvironmentIds(...args))
        .then((saved) => {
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
// Unrelated IPC registrations and recorders; the removal path itself runs for real.
vi.mock('./connectivity/runtime-environment-connectivity-handlers', () => ({
  registerRuntimeEnvironmentConnectivityHandlers: vi.fn(),
  registerRuntimeEnvironmentPassiveHandlers: vi.fn()
}))
vi.mock('./lazy-runtime-environment-handlers', () => ({
  registerLazyRuntimeEnvironmentHandlers: vi.fn()
}))
vi.mock('./subscriptions/runtime-environment-subscription-handlers', () => ({
  registerRuntimeEnvironmentSubscriptionHandlers: vi.fn()
}))
vi.mock('./port-forwarding/runtime-environment-port-forward-handlers', () => ({
  forgetPortForwardsOfRemovedEnvironments: async () => {},
  registerRuntimeEnvironmentPortForwardHandlers: vi.fn()
}))
vi.mock('./catalog/runtime-environment-session-reconcile', () => ({
  reconcileOrphanedRuntimeSessions: vi.fn()
}))
vi.mock('./catalog/runtime-environment-catalog-broadcast', () => ({
  publishRuntimeEnvironmentCatalogChanged: vi.fn()
}))
// The real host registry and route state, wired as the Electron-bound browser runtime wires them.
vi.mock(
  '../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-runtime',
  async () => {
    const state =
      await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state')
    const { PairedRuntimeBrowserClientHostRegistry } =
      await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-registry')
    const gate = (key: string): Promise<void> => browserHosts.gates.get(key) ?? Promise.resolve()
    const registry = new PairedRuntimeBrowserClientHostRegistry({
      createComposition: (input) => {
        const host = `${input.environmentId}@${input.pairingRevision}`
        return {
          start: async () => {
            await gate(`start:${host}`)
            return {
              authorityRuntimeId: 'runtime',
              authorityEpoch: 'epoch',
              browserHostClientId: 'client',
              browserHostGeneration: input.pairingRevision
            }
          },
          replaceAuthority: () => Promise.reject(new Error('unused')),
          retirePage: async () => false,
          hostsPage: () => false,
          close: async () => {
            await gate(`close:${host}`)
            browserHosts.closed.push(host)
            return true
          },
          whenClosed: async () => {}
        }
      }
    })
    const retire = (environmentId: string, error?: Error): Promise<boolean> => {
      state.retirePairedRuntimeBrowserClientHostRoute(environmentId)
      return registry.retireEnvironment(environmentId, error)
    }
    state.registerPairedRuntimeBrowserClientHostPageQuery(() => false)
    state.registerPairedRuntimeBrowserClientHostRetirement(retire)
    browserHosts.start = async (environmentId, pairingRevision) => {
      const startedAtEpoch = state.pairedRuntimeBrowserClientHostRouteEpoch(environmentId)
      await registry.start({ environmentId, pairingRevision, authorityRuntimeId: 'runtime' })
      const scope = `${environmentId}@${pairingRevision}`
      const route = {
        authorityConnectionIdentity: scope,
        pairingAuthorityConnectionIdentity: scope,
        legacyAuthorityConnectionIdentity: scope,
        orcaProfileId: 'profile',
        executionHostIdentity: scope,
        legacyExecutionHostIdentity: scope,
        storageScope: scope
      }
      if (
        state.publishPairedRuntimeBrowserClientHostRoute(environmentId, route, startedAtEpoch) ===
        'retired'
      ) {
        throw new Error('paired_runtime_browser_client_host_retired')
      }
      browserHosts.published.push(scope)
    }
    return { retirePairedRuntimeBrowserClientHostEnvironment: retire }
  }
)

import { startRemovedServerFixture } from './catalog/removed-server-test-fixture'
import {
  invalidateRuntimeEnvironmentTransport,
  registerRuntimeEnvironmentHandlers
} from './runtime-environments'
import { onRuntimeEnvironmentTransportGenerationRetired } from './connections/runtime-environment-transport-generation'
import { getPairedRuntimeBrowserClientRouteIdentity } from '../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state'

import { publishRuntimeEnvironmentCatalogChanged } from './catalog/runtime-environment-catalog-broadcast'
import { RemoteRuntimeSharedControlConnection } from '../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import { onRuntimeEnvironmentTransportPublished } from './connections/runtime-environment-transport-publication'
import { getOwnedRuntimeEnvironmentStatusOwner } from './connections/runtime-environment-request-connections'

const userDataPath = mkdtempSync(join(tmpdir(), 'orca-removed-desktop-'))
getPathMock.mockReturnValue(userDataPath)
let fixture: Awaited<ReturnType<typeof startRemovedServerFixture>>
const settings = { activeRuntimeEnvironmentId: null }
const storeFor = (getSshTargets: () => never[]): Store =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: registration on this path reads only these three; every handler that would use more is mocked above
  ({
    getSettings: () => settings,
    updateSettings: () => settings,
    getSshTargets
  }) as unknown as Store
const store = storeFor(() => [])

// One turn of the event loop, so pending rejections and continuations have run.
const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const afterNextRead = async (before: number): Promise<void> => {
  await vi.waitFor(() => expect(reads.settled).toBeGreaterThan(before), { timeout: 5_000 })
  await nextTurn()
}
// The shared setup resets the app environment before each test; this suite's paths live here.
const useUserDataPath = (): void => installFakeAppEnvironment({ getPath: () => userDataPath })
const held = (): Promise<void> & { release: () => void; fail: (error: Error) => void } => {
  let release = (): void => {}
  let fail = (_error: Error): void => {}
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve
    fail = reject
  })
  return Object.assign(promise, { release, fail })
}
// The saved list as `orca environment rm` and re-pairing leave it, written from outside the app.
const saved = new Map<string, number | undefined>()
const write = (): void =>
  fixture.save([...saved].map(([id, pairingRevision]) => ({ id, pairingRevision })))
const remove = (...ids: string[]): void => {
  ids.forEach((id) => saved.delete(id))
  write()
}
const readd = (id: string, pairingRevision: number): void => {
  saved.set(id, pairingRevision)
  write()
}
// One more registry change and the pass it starts, so anything a later pass would do has happened.
let nudges = 0
const nudge = async (): Promise<void> => {
  const before = reads.settled
  saved.set(`nudge-${++nudges}`, undefined)
  write()
  await afterNextRead(before)
}
// Opens the re-added server's socket, then uses it again after a later pass: a live cached socket
// is reused, so it publishes once; a retired one would be replaced and publish again.
const expectReplacementSocketSurvives = async (id: string): Promise<void> => {
  let published = 0
  const stop = onRuntimeEnvironmentTransportPublished((environmentId) => {
    published += environmentId === id ? 1 : 0
  })
  fixture.dial(id)
  await nudge()
  fixture.dial(id)
  await nextTurn()
  stop()
  expect(published).toBe(1)
  expect(fixture.held().has(id)).toBe(true)
}

beforeAll(async () => {
  useUserDataPath()
  fixture = await startRemovedServerFixture(userDataPath)
  // Loads the browser runtime stand-in, as opening a paired browser page would.
  await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-runtime')
  const ids = ['quiet', 'late', 'same', 'slow', 'quick', 'race', 'child', 'stuck']
  for (const id of [fixture.keptId, ...ids]) {
    saved.set(id, undefined)
  }
  write()
  await registerRuntimeEnvironmentHandlers(store)
})
beforeEach(useUserDataPath)
afterAll(() => {
  fixture.close()
  rmSync(userDataPath, { recursive: true, force: true })
})

describe('desktop: a server removed outside Settings stops redialing', () => {
  it('retires it after the read that saw the removal failed, with no further write', async () => {
    fixture.dial('quiet')
    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(true), { timeout: 5_000 })

    // The read that sees the removal fails; nothing writes the registry again.
    reads.failWithout = 'quiet'
    reads.probe = () => fixture.held().has('quiet')
    remove('quiet')

    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(false), { timeout: 5_000 })
    // That read did see the removal and fail while the server was held; a later read retired it.
    expect(reads.faulted?.held).toBe(true)
    expect(reads.settled).toBeGreaterThan(reads.faulted?.settled ?? Infinity)
    expect(fixture.held().has(fixture.keptId)).toBe(true)
  })

  it('retires a transport that publishes after the removal scan, with no further write', async () => {
    const before = reads.count
    remove('late')
    await vi.waitFor(() => expect(reads.count).toBeGreaterThan(before), { timeout: 5_000 })
    await vi.waitFor(() => expect(fixture.held().has('late')).toBe(false), { timeout: 5_000 })

    // A caller that resolved `late` before the write opens its socket only now.
    fixture.dial('late')

    await vi.waitFor(() => expect(fixture.held().has('late')).toBe(false), { timeout: 5_000 })
  })

  it('leaves a same-id replacement and its browser route alone while retiring the removed one', async () => {
    await browserHosts.start('same', 1)
    let readded = false
    const stopListening = onRuntimeEnvironmentTransportGenerationRetired((environmentId) => {
      if (environmentId !== 'same' || readded) {
        return
      }
      readded = true
      // Re-paired under the same id as soon as the removal is acted on, before its cleanup settles.
      setImmediate(() => {
        readd('same', 2)
        void browserHosts.start('same', 2)
      })
    })

    remove('same')
    await vi.waitFor(() => expect(browserHosts.closed).toContain('same@1'), { timeout: 5_000 })
    await vi.waitFor(() => expect(browserHosts.published).toContain('same@2'), { timeout: 5_000 })
    // One more registry change, so a pass that began after the replacement has run too.
    const before = reads.settled
    saved.set('nudge', undefined)
    write()
    await afterNextRead(before)
    stopListening()

    expect(browserHosts.closed).not.toContain('same@2')
    expect(getPairedRuntimeBrowserClientRouteIdentity('same')?.storageScope).toBe('same@2')
  })

  it("retires another server while one server's browser close is still pending", async () => {
    await browserHosts.start('slow', 1)
    const slowClose = held()
    browserHosts.gates.set('close:slow@1', slowClose)
    fixture.dial('quick')
    remove('slow')
    await vi.waitFor(() => expect(getPairedRuntimeBrowserClientRouteIdentity('slow')).toBeNull(), {
      timeout: 5_000
    })

    remove('quick')

    await vi.waitFor(() => expect(fixture.held().has('quick')).toBe(false), { timeout: 5_000 })
    expect(browserHosts.closed).not.toContain('slow@1')
    slowClose.release()
    await vi.waitFor(() => expect(browserHosts.closed).toContain('slow@1'), { timeout: 5_000 })
  })

  it('never publishes the route of a start that began before its removal, and serves the re-added host', async () => {
    const oldStart = held()
    browserHosts.gates.set('start:race@1', oldStart)
    const oldOutcome = browserHosts.start('race', 1).then(
      () => 'published',
      (error: Error) => error.message
    )
    remove('race')
    await vi.waitFor(() => expect(fixture.held().has('race')).toBe(false), { timeout: 5_000 })
    readd('race', 2)
    const replacement = browserHosts.start('race', 2)

    oldStart.release()

    await expect(oldOutcome).resolves.toBe('paired_runtime_browser_client_host_retired')
    await replacement
    expect(browserHosts.published).not.toContain('race@1')
    expect(getPairedRuntimeBrowserClientRouteIdentity('race')?.storageScope).toBe('race@2')
  })

  it('runs every sibling past a throwing one and keeps retrying a failed close after a same-id re-add', async () => {
    fixture.dial('child')
    await vi.waitFor(() => expect(fixture.held().has('child')).toBe(true), { timeout: 5_000 })
    // Armed only now: opening the first socket also advances the generation, and the throwing
    // listener must fire on the removal, not on that dial.
    const heard: string[] = []
    let firstThrew = false
    const stopFirst = onRuntimeEnvironmentTransportGenerationRetired((environmentId) => {
      if (environmentId === 'child' && !firstThrew) {
        firstThrew = true
        throw new Error('listener failed')
      }
    })
    const stopSecond = onRuntimeEnvironmentTransportGenerationRetired((id) => heard.push(id))
    const realClose = RemoteRuntimeSharedControlConnection.prototype.close
    const closedFor = new Set<RemoteRuntimeSharedControlConnection>()
    const failed: RemoteRuntimeSharedControlConnection[] = []
    const closeSpy = vi
      .spyOn(RemoteRuntimeSharedControlConnection.prototype, 'close')
      .mockImplementation(function (this: RemoteRuntimeSharedControlConnection, error?: Error) {
        if (failed.length === 0) {
          failed.push(this)
          throw new Error('close failed')
        }
        realClose.call(this, error)
        closedFor.add(this)
      })

    remove('child')
    await vi.waitFor(() => expect(failed).toHaveLength(1), { timeout: 5_000 })
    readd('child', 2)

    expect(heard).toContain('child')
    await vi.waitFor(() => expect(closedFor.has(failed[0])).toBe(true), {
      timeout: 5_000
    })
    closeSpy.mockRestore()
    await expectReplacementSocketSurvives('child')
    stopFirst()
    stopSecond()
  })

  it('closes an old socket whose close failed while its browser release is held, with no further write', async () => {
    // A settled pass first, so no retry left armed by earlier cases can do the recovery here.
    await nudge()
    await browserHosts.start('stuck', 1)
    const release = held()
    browserHosts.gates.set('close:stuck@1', release)
    fixture.dial('stuck')
    await vi.waitFor(() => expect(fixture.held().has('stuck')).toBe(true), { timeout: 5_000 })
    const realClose = RemoteRuntimeSharedControlConnection.prototype.close
    const failed: RemoteRuntimeSharedControlConnection[] = []
    const closed = new Set<RemoteRuntimeSharedControlConnection>()
    const closeSpy = vi
      .spyOn(RemoteRuntimeSharedControlConnection.prototype, 'close')
      .mockImplementation(function (this: RemoteRuntimeSharedControlConnection, error?: Error) {
        if (failed.length === 0) {
          failed.push(this)
          throw new Error('close failed')
        }
        realClose.call(this, error)
        closed.add(this)
      })

    remove('stuck')
    await vi.waitFor(() => expect(failed).toHaveLength(1), { timeout: 5_000 })

    // Recovered on its own while the browser release is still held and nothing rewrites the list.
    // Within one backoff step (1 s doubling) of the failure.
    await vi.waitFor(() => expect(closed.has(failed[0])).toBe(true), { timeout: 10_000 })
    expect(browserHosts.closed).not.toContain('stuck@1')
    closeSpy.mockRestore()
    release.release()

    readd('stuck', 2)
    await expectReplacementSocketSurvives('stuck')
  })

  it("settles Settings' Remove only with the browser release, rejecting with its failure", async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    await browserHosts.start(fixture.keptId, 1)
    const close = held()
    browserHosts.gates.set(`close:${fixture.keptId}@1`, close)
    let settled = false
    const retiredOwner = getOwnedRuntimeEnvironmentStatusOwner(fixture.keptId)
    expect(retiredOwner).toBeDefined()
    const invalidation = invalidateRuntimeEnvironmentTransport(fixture.keptId).finally(() => {
      settled = true
    })
    // Retirement drops the status owner at once; reactivation installs a new one.
    await vi.waitFor(
      () => {
        const owner = getOwnedRuntimeEnvironmentStatusOwner(fixture.keptId)
        expect(owner).toBeDefined()
        expect(owner).not.toBe(retiredOwner)
      },
      { timeout: 5_000 }
    )
    await nextTurn()
    expect(settled).toBe(false)

    close.fail(new Error('release failed'))

    await expect(invalidation).rejects.toThrow('release failed')
    await nextTurn()
    process.off('unhandledRejection', unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('lets only the replacing registration act once an older one resumes', async () => {
    vi.mocked(publishRuntimeEnvironmentCatalogChanged).mockClear()
    const readHold = held()
    reads.gate = readHold
    const before = reads.count
    remove('quick')
    // The first registration's watch is now waiting on its read.
    await vi.waitFor(() => expect(reads.count).toBeGreaterThan(before), { timeout: 5_000 })
    const startupHold = held()
    const staleSshTargets = vi.fn(() => [])
    const stale = registerRuntimeEnvironmentHandlers(storeFor(staleSshTargets), startupHold)
    const replacement = registerRuntimeEnvironmentHandlers(store)

    reads.gate = null
    readHold.release()
    startupHold.release()
    await Promise.all([stale, replacement])
    // Every read issued so far, the held one included, has finished, and so has whatever the stale
    // watch did after it.
    await vi.waitFor(() => expect(reads.settled).toBe(reads.count), { timeout: 5_000 })
    await nextTurn()

    expect(publishRuntimeEnvironmentCatalogChanged).not.toHaveBeenCalled()
    expect(staleSshTargets).not.toHaveBeenCalled()
  })
})
