import '../../../shared/remote-runtime/host-store/environment-store-worker-test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as SavedIds from './catalog/runtime-environment-saved-ids'
import type { Store } from '../../persistence/loading-store/store'

type FakeBrowserHosts = {
  closed: string[]
  start: (environmentId: string, pairingRevision: number) => Promise<void>
}
const { getPathMock, reads, browserHosts } = vi.hoisted(() => {
  const hosts: FakeBrowserHosts = { closed: [], start: async () => {} }
  return { getPathMock: vi.fn(), reads: { count: 0, failNext: 0 }, browserHosts: hosts }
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
      if (reads.failNext > 0) {
        reads.failNext -= 1
        return Promise.resolve(null)
      }
      return actual.readSavedRuntimeEnvironmentIds(...args)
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
// The real host registry and route state behind a stand-in for the Electron-bound browser runtime.
vi.mock(
  '../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-runtime',
  async () => {
    const state =
      await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state')
    const { PairedRuntimeBrowserClientHostRegistry } =
      await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-registry')
    const { noteRuntimeEnvironmentTransportPublished } =
      await import('./connections/runtime-environment-transport-publication')
    const registry = new PairedRuntimeBrowserClientHostRegistry({
      createComposition: (input) => ({
        start: async () => ({
          authorityRuntimeId: 'runtime',
          authorityEpoch: 'epoch',
          browserHostClientId: 'client',
          browserHostGeneration: input.pairingRevision
        }),
        replaceAuthority: () => Promise.reject(new Error('unused')),
        retirePage: async () => false,
        hostsPage: () => false,
        close: async () => {
          browserHosts.closed.push(`${input.environmentId}@${input.pairingRevision}`)
          return true
        },
        whenClosed: async () => {}
      })
    })
    const retire = (environmentId: string, error?: Error): Promise<boolean> => {
      state.clientHostRouteIdentities.delete(environmentId)
      return registry.retireEnvironment(environmentId, error)
    }
    state.registerPairedRuntimeBrowserClientHostPageQuery(() => false)
    state.registerPairedRuntimeBrowserClientHostRetirement(retire)
    browserHosts.start = async (environmentId, pairingRevision) => {
      await registry.start({ environmentId, pairingRevision, authorityRuntimeId: 'runtime' })
      const storageScope = `${environmentId}@${pairingRevision}`
      state.clientHostRouteIdentities.set(environmentId, {
        authorityConnectionIdentity: storageScope,
        pairingAuthorityConnectionIdentity: storageScope,
        legacyAuthorityConnectionIdentity: storageScope,
        orcaProfileId: 'profile',
        executionHostIdentity: storageScope,
        legacyExecutionHostIdentity: storageScope,
        storageScope
      })
      noteRuntimeEnvironmentTransportPublished(environmentId)
    }
    return { retirePairedRuntimeBrowserClientHostEnvironment: retire }
  }
)

import { startRemovedServerFixture } from './catalog/removed-server-test-fixture'
import { registerRuntimeEnvironmentHandlers } from './runtime-environments'
import { onRuntimeEnvironmentTransportGenerationRetired } from './connections/runtime-environment-transport-generation'
import { getPairedRuntimeBrowserClientRouteIdentity } from '../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state'

const userDataPath = mkdtempSync(join(tmpdir(), 'orca-removed-desktop-'))
getPathMock.mockReturnValue(userDataPath)
let fixture: Awaited<ReturnType<typeof startRemovedServerFixture>>
const settings = { activeRuntimeEnvironmentId: null }
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: registration on this path reads only these three; every handler that would use more is mocked above
const store = {
  getSettings: () => settings,
  updateSettings: () => settings,
  getSshTargets: () => []
} as unknown as Store

const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

beforeAll(async () => {
  fixture = await startRemovedServerFixture(userDataPath)
  // Loads the stand-in browser runtime, as opening a paired browser page would.
  await import('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-runtime')
  fixture.save([{ id: fixture.keptId }, { id: 'quiet' }, { id: 'late' }, { id: 'same' }])
  await registerRuntimeEnvironmentHandlers(store)
})
afterAll(() => {
  fixture.close()
  rmSync(userDataPath, { recursive: true, force: true })
})

describe('desktop: a server removed outside Settings stops redialing', () => {
  it('retires it after the read that saw the removal failed, with no further write', async () => {
    fixture.dial('quiet')
    await settle(500)
    expect(fixture.held().has('quiet')).toBe(true)

    // Both reads this change triggers fail; nothing writes the registry again.
    reads.failNext = 2
    fixture.save([{ id: fixture.keptId }, { id: 'late' }, { id: 'same' }])

    await vi.waitFor(() => expect(fixture.held().has('quiet')).toBe(false), { timeout: 5_000 })
    expect(fixture.held().has(fixture.keptId)).toBe(true)
  })

  it('retires a transport that publishes after the removal scan, with no further write', async () => {
    const before = reads.count
    fixture.save([{ id: fixture.keptId }, { id: 'same' }])
    await vi.waitFor(() => expect(reads.count).toBeGreaterThan(before), { timeout: 5_000 })
    await settle(300)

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
        fixture.save([{ id: fixture.keptId }, { id: 'same', pairingRevision: 2 }])
        void browserHosts.start('same', 2)
      })
    })

    fixture.save([{ id: fixture.keptId }])
    await vi.waitFor(() => expect(browserHosts.closed).toContain('same@1'), { timeout: 5_000 })
    await settle(1_500)
    stopListening()

    expect(browserHosts.closed).not.toContain('same@2')
    expect(getPairedRuntimeBrowserClientRouteIdentity('same')?.storageScope).toBe('same@2')
  })
})
