import { beforeEach, describe, expect, it, vi } from 'vitest'

type DesktopMocks = {
  onRegistryChanged: (() => Promise<void>) | undefined
  saved: Set<string> | null
  heldIds: Set<string>
  retireTransports: ReturnType<typeof vi.fn<(environmentId: string) => void>>
  retireRelay: ReturnType<typeof vi.fn<(environmentId: string) => void>>
  resetBridge: ReturnType<typeof vi.fn<(environmentId: string) => void>>
}

const mocks: DesktopMocks = vi.hoisted(() => ({
  onRegistryChanged: undefined,
  saved: new Set<string>(),
  heldIds: new Set<string>(),
  retireTransports: vi.fn<(environmentId: string) => void>(),
  retireRelay: vi.fn<(environmentId: string) => void>(),
  resetBridge: vi.fn<(environmentId: string) => void>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/user-data' },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeAllListeners: vi.fn() }
}))
vi.mock('./catalog/runtime-environment-preference', () => ({
  watchRuntimeEnvironmentPreference: (
    _store: unknown,
    _root: string,
    onChanged: () => Promise<void>
  ) => {
    mocks.onRegistryChanged = onChanged
    return () => {}
  }
}))
vi.mock('./catalog/runtime-environment-saved-ids', () => ({
  readSavedRuntimeEnvironmentIds: async () => mocks.saved
}))
vi.mock('./connections/runtime-environment-request-connections', () => ({
  getRuntimeEnvironmentStatusOwner: vi.fn(async () => ({ activate: vi.fn() }))
}))
vi.mock('./connections/runtime-environment-transport-retirement', () => ({
  listRuntimeEnvironmentTransportIds: () => new Set(mocks.heldIds),
  retireRemoteRuntimeTransports: (environmentId: string) => mocks.retireTransports(environmentId)
}))
vi.mock('./mobile-relay/runtime-environment-mobile-relay-hosts', () => ({
  retireMobileDesktopRelayEnvironment: (environmentId: string) => mocks.retireRelay(environmentId)
}))
vi.mock('../browser/desktop-browser-bridge-reconcile', () => ({
  resetDesktopBrowserBridgeEnvironment: (environmentId: string) => mocks.resetBridge(environmentId)
}))
vi.mock('../../../shared/remote-runtime/host-store/runtime-environment-store', () => ({
  listEnvironments: async () => [...(mocks.saved ?? [])].map((id) => ({ id }))
}))
vi.mock('./catalog/runtime-environment-session-reconcile', () => ({
  reconcileOrphanedRuntimeSessions: vi.fn()
}))
vi.mock('./port-forwarding/runtime-environment-port-forward-handlers', () => ({
  forgetPortForwardsOfRemovedEnvironments: vi.fn(async () => {}),
  registerRuntimeEnvironmentPortForwardHandlers: vi.fn()
}))
vi.mock('./catalog/runtime-environment-catalog-broadcast', () => ({
  publishRuntimeEnvironmentCatalogChanged: vi.fn()
}))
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
vi.mock('./pairing/runtime-environment-pairing-refusal-registry', () => ({
  setRefusedPairingHandlers: vi.fn()
}))
vi.mock('../../managed-server/lifecycle/orcad-managed-pairing-repaired-listener', () => ({
  setManagedOrcadPairingRepairedListener: vi.fn()
}))
vi.mock('../../managed-server/lifecycle/orcad-managed-tunnel', () => ({
  forgetManagedOrcadAutomaticFailures: vi.fn()
}))
vi.mock('../ssh/ssh-host-user-disconnect', () => ({
  holdLaunchReconnectOptOuts: vi.fn(async () => {})
}))
vi.mock('./connections/runtime-environment-shared-control-support', () => ({
  resetSharedControlSupport: vi.fn()
}))
vi.mock('../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state', () => ({
  hasLoadedPairedRuntimeBrowserClientHosts: () => false
}))

import { registerRuntimeEnvironmentHandlers } from './runtime-environments'
import type { Store } from '../../persistence/loading-store/store'

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: every other Store consumer on this path is mocked; registration itself reads only getSshTargets
const store = { getSshTargets: () => [] } as unknown as Store

beforeEach(() => {
  vi.clearAllMocks()
  mocks.heldIds.clear()
})

describe('desktop registry watch: servers removed outside Settings', () => {
  it('retires every transport of a server `orca environment rm` removed', async () => {
    mocks.saved = new Set(['kept', 'removed'])
    await registerRuntimeEnvironmentHandlers(store)
    // The watch's state is per process; earlier tests' reads do not count here.
    vi.clearAllMocks()
    mocks.heldIds.add('kept').add('removed')

    mocks.saved = new Set(['kept'])
    await mocks.onRegistryChanged?.()

    expect(mocks.retireTransports.mock.calls).toEqual([['removed']])
    expect(mocks.retireRelay.mock.calls).toEqual([['removed']])
    expect(mocks.resetBridge.mock.calls).toEqual([['removed']])
  })

  it('leaves every server connected while the registry cannot be read', async () => {
    mocks.saved = new Set(['a'])
    await registerRuntimeEnvironmentHandlers(store)
    // The watch's state is per process; earlier tests' reads do not count here.
    vi.clearAllMocks()
    mocks.heldIds.add('a')

    mocks.saved = null
    await mocks.onRegistryChanged?.()

    expect(mocks.retireTransports).not.toHaveBeenCalled()
  })
})
