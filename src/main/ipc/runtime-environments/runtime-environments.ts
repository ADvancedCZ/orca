import { holdLaunchReconnectOptOuts } from '../ssh/ssh-host-user-disconnect'
import { createAiVaultAssociationObserver } from '../ai-vault/ai-vault-projection-dependency'
import { invalidateAiVaultHostLegCache } from '../ai-vault/ai-vault-host-leg-cache'
import { registerRuntimeEnvironmentSubscriptionHandlers } from './subscriptions/runtime-environment-subscription-handlers'
import type {
  RetainedRemoteRuntimeSubscription,
  PendingRuntimeSubscription
} from './subscriptions/runtime-environment-subscription-setup'
import { ipcMain } from 'electron'
import { getRuntimeEnvironmentRegistryRoot } from './catalog/runtime-environment-registry-root'
import { listEnvironments } from '../../../shared/remote-runtime/host-store/runtime-environment-store'
import type { Store } from '../../persistence/loading-store/store'
import { recordRemoteLayoutFrame } from '../../remote-layout-snapshot/remote-layout-snapshot-recorder'
import { recordHostRepoCatalogAnswer } from '../../host-repo-catalog-snapshot/host-repo-catalog-snapshot-recorder'
import {
  registerRuntimeEnvironmentConnectivityHandlers,
  registerRuntimeEnvironmentPassiveHandlers
} from './connectivity/runtime-environment-connectivity-handlers'
import { isRuntimeEnvironmentManuallyDisconnected } from './connectivity/runtime-environment-manual-disconnect'
import { getRuntimeEnvironmentStatusOwner } from './connections/runtime-environment-request-connections'
import {
  listRuntimeEnvironmentTransportIds,
  retireRemoteRuntimeTransports
} from './connections/runtime-environment-transport-retirement'
import { setRefusedPairingHandlers } from './pairing/runtime-environment-pairing-refusal-registry'
import { setManagedOrcadPairingRepairedListener } from '../../managed-server/lifecycle/orcad-managed-pairing-repaired-listener'
import { forgetManagedOrcadAutomaticFailures } from '../../managed-server/lifecycle/orcad-managed-tunnel'
import { onRuntimeEnvironmentTransportGenerationRetired } from './connections/runtime-environment-transport-generation'
import { resetSharedControlSupport } from './connections/runtime-environment-shared-control-support'
import { RUNTIME_ENVIRONMENT_HANDLER_CHANNELS } from './runtime-environment-handler-channels'
import { registerLazyRuntimeEnvironmentHandlers } from './lazy-runtime-environment-handlers'
import { reconcileOrphanedRuntimeSessions } from './catalog/runtime-environment-session-reconcile'
import { readSavedRuntimeEnvironmentIds } from './catalog/runtime-environment-saved-ids'
import {
  listPairedRuntimeBrowserClientHostEnvironmentIds,
  retireLoadedPairedRuntimeBrowserClientHostEnvironment
} from '../../browser/client-hosts/lifecycle/paired-runtime-browser-client-host-state'
import {
  forgetPortForwardsOfRemovedEnvironments,
  registerRuntimeEnvironmentPortForwardHandlers
} from './port-forwarding/runtime-environment-port-forward-handlers'
import {
  createRemovedRuntimeEnvironmentReconciler,
  type RemovedRuntimeEnvironmentReconciler
} from './catalog/runtime-environment-removed-transports'
import { closeOrRetain, runEveryStep } from './connections/run-every-cleanup'
import { retireMobileDesktopRelayEnvironment } from './mobile-relay/runtime-environment-mobile-relay-hosts'
import { watchRuntimeEnvironmentPreference } from './catalog/runtime-environment-preference'
import { publishRuntimeEnvironmentCatalogChanged } from './catalog/runtime-environment-catalog-broadcast'
import { isGatedOffWslHost } from '../../wsl/host-lifecycle/wsl-host-gate'
import { resetDesktopBrowserBridgeEnvironment } from '../browser/desktop-browser-bridge-reconcile'

const remoteRuntimeSubscriptions = new Map<string, RetainedRemoteRuntimeSubscription>()
const getUserDataPath = getRuntimeEnvironmentRegistryRoot

function closeSubscriptionsForEnvironment(environmentId: string): void {
  // Every sibling closes even when an earlier one throws; a pending setup keeps its own entry.
  runEveryStep([
    ...[...pendingSubscriptions.values()]
      .filter((pending) => pending.environmentId === environmentId)
      .map((pending) => () => pending.close()),
    () => void closeEstablishedSubscriptionsForEnvironment(environmentId)
  ])
}

function closeEstablishedSubscriptionsForEnvironment(environmentId: string): number {
  let closed = 0
  // Removed runtimes must release terminal/browser sockets before renderer teardown.
  for (const [subscriptionId, subscription] of remoteRuntimeSubscriptions) {
    if (subscription.environmentId !== environmentId) {
      continue
    }
    closed += 1
    remoteRuntimeSubscriptions.delete(subscriptionId)
    // Isolate close and notification failures so neither strands this environment's sibling subscriptions.
    try {
      closeOrRetain(() => subscription.close())
    } catch (error) {
      console.warn('[runtime-environments] subscription close failed during retirement:', error)
    }
    try {
      // Shared-control logical close does not call back.
      subscription.notifyClosed()
    } catch (error) {
      console.warn('[runtime-environments] subscription close notice failed:', error)
    }
  }
  return closed
}
// A retired generation's frames are discarded (runtime-environment-subscription-handlers.ts), so its
// streams must close and tell their renderers, which resubscribe from where they left off. Streams
// still being set up fail their own generation check instead.
onRuntimeEnvironmentTransportGenerationRetired((environmentId) => {
  const closed = closeEstablishedSubscriptionsForEnvironment(environmentId)
  if (closed > 0) {
    console.warn(`[runtime-environments] transport retired; reopening ${closed} stream(s)`, {
      environmentId
    })
  }
})

/** Every step starts before this returns, browser host retirement included, so a same-ID
 *  replacement that resolves later queues behind it; one failed step skips no other. */
function retireEnvironmentTransports(environmentId: string): Promise<void> {
  const error = new Error('Runtime environment transport was invalidated')
  const released = retireLoadedPairedRuntimeBrowserClientHostEnvironment(environmentId, error)
  const browser = Promise.resolve(released).then(() => undefined)
  try {
    runEveryStep([
      () => retireRemoteRuntimeTransports(environmentId),
      () => closeSubscriptionsForEnvironment(environmentId),
      () => retireMobileDesktopRelayEnvironment(environmentId),
      () => resetDesktopBrowserBridgeEnvironment(environmentId)
    ])
  } catch (failure) {
    // The browser release still settles first; the sibling failure is what the caller owes.
    return browser.then(
      () => {
        throw failure
      },
      () => {
        throw failure
      }
    )
  }
  return browser
}

/** Servers anything on this desktop holds open: sockets, status owners, streams, browser routes. */
function listHeldEnvironmentIds(): Set<string> {
  const held = listRuntimeEnvironmentTransportIds()
  // Pending setups are keyed by the renderer's selector, not yet a resolved id; their sockets count.
  for (const subscription of remoteRuntimeSubscriptions.values()) {
    held.add(subscription.environmentId)
  }
  for (const environmentId of listPairedRuntimeBrowserClientHostEnvironmentIds()) {
    held.add(environmentId)
  }
  return held
}

/** Settles once the environment's client-hosted browser pages are released and its status is
 *  reactivated; rejects when either failed, so a partition clear knows the release did not finish. */
export async function invalidateRuntimeEnvironmentTransport(environmentId: string): Promise<void> {
  // Same-ID re-pairing must retire every transport authenticated as the former peer. Both are
  // settled on every path, with rejection handling attached before either can fail.
  const [released, reactivated] = await Promise.allSettled([
    retireEnvironmentTransports(environmentId),
    reactivateRuntimeEnvironmentStatus(environmentId)
  ])
  for (const result of [released, reactivated]) {
    if (result.status === 'rejected') {
      throw result.reason
    }
  }
}

/** CLI update/rollback re-pairing needs a new status owner to publish the saved revision to renderers. */
async function reactivateRuntimeEnvironmentStatus(environmentId: string): Promise<void> {
  const userDataPath = getUserDataPath()
  if (
    isRuntimeEnvironmentManuallyDisconnected(environmentId) ||
    !(await listEnvironments(userDataPath)).some(
      (environment) => environment.id === environmentId && !isGatedOffWslHost(environment)
    )
  ) {
    return
  }
  ;(await getRuntimeEnvironmentStatusOwner(userDataPath, environmentId)).activate()
}

/** The removal read also proves which servers' sessions and port forwards are gone. */
function retireStateOfRemovedEnvironments(store: Store, known: ReadonlySet<string>): void {
  try {
    reconcileOrphanedRuntimeSessions(store, known)
  } catch (error) {
    console.warn('[runtime-environments] orphaned session reconcile failed:', error)
  }
  void forgetPortForwardsOfRemovedEnvironments(known).catch((error: unknown) => {
    console.warn('[runtime-environments] removed server port forward cleanup failed:', error)
  })
}

const pendingSubscriptions = new Map<string, PendingRuntimeSubscription>()
let stopPreferenceWatch: (() => void) | undefined
let activeRegistration: RemovedRuntimeEnvironmentReconciler | undefined

export async function registerRuntimeEnvironmentHandlers(
  store: Store,
  hostInitialization?: Promise<void>
): Promise<void> {
  stopPreferenceWatch?.()
  activeRegistration?.stop()
  // Settings' Remove invalidates its server itself; a CLI or script removal only rewrites the
  // registry, and the server's sockets would otherwise redial until restart (#20995). One read
  // per pass decides transports, sessions and port forwards alike.
  const reconciler = createRemovedRuntimeEnvironmentReconciler({
    readSaved: () => readSavedRuntimeEnvironmentIds(getUserDataPath()),
    listHeldIds: listHeldEnvironmentIds,
    retire: retireEnvironmentTransports,
    onSaved: (known) => retireStateOfRemovedEnvironments(store, known)
  })
  activeRegistration = reconciler
  // A replaced registration's continuations must not mutate or publish anything.
  const isActive = (): boolean => activeRegistration === reconciler
  stopPreferenceWatch = watchRuntimeEnvironmentPreference(store, getUserDataPath(), async () => {
    await reconciler.request()
    if (isActive()) {
      publishRuntimeEnvironmentCatalogChanged()
    }
  })
  for (const pending of pendingSubscriptions.values()) {
    pending.close()
  }
  pendingSubscriptions.clear()
  // Direct re-registration must not accumulate binary-send listeners.
  resetSharedControlSupport()
  for (const channel of RUNTIME_ENVIRONMENT_HANDLER_CHANNELS) {
    ipcMain.removeHandler(channel)
  }
  ipcMain.removeAllListeners('runtimeEnvironments:subscriptionBinary')
  registerRuntimeEnvironmentConnectivityHandlers({
    store,
    getUserDataPath,
    invalidateTransport: invalidateRuntimeEnvironmentTransport
  })
  registerRuntimeEnvironmentPortForwardHandlers({ getUserDataPath, store })
  registerRuntimeEnvironmentPassiveHandlers(getUserDataPath, (environment, method, response) =>
    recordHostRepoCatalogAnswer(store, environment, method, response)
  )
  setManagedOrcadPairingRepairedListener(invalidateRuntimeEnvironmentTransport)
  setRefusedPairingHandlers({
    recover: async (environmentId) => {
      const { recoverRefusedManagedPairing } =
        await import('./pairing/runtime-environment-managed-pairing-refusal')
      return await recoverRefusedManagedPairing(getUserDataPath(), environmentId)
    },
    sharedControl: async (environmentId) => {
      const { handleManagedSharedControlRefusal } =
        await import('./pairing/runtime-environment-managed-pairing-refusal')
      return await handleManagedSharedControlRefusal(getUserDataPath(), environmentId)
    },
    connectRequested: (environmentId) =>
      forgetManagedOrcadAutomaticFailures(getUserDataPath(), environmentId)
  })
  registerLazyRuntimeEnvironmentHandlers({
    store,
    getUserDataPath,
    invalidateTransport: invalidateRuntimeEnvironmentTransport
  })
  registerRuntimeEnvironmentSubscriptionHandlers({
    createAssociationObserver: (environmentId, identity) =>
      createAiVaultAssociationObserver(environmentId, identity, invalidateAiVaultHostLegCache),
    getUserDataPath,
    remoteRuntimeSubscriptions,
    pendingSubscriptions,
    recordLayoutFrame: (environmentId, method, response) =>
      recordRemoteLayoutFrame(store, environmentId, method, response)
  })
  await hostInitialization
  if (!isActive()) {
    return
  }
  await holdLaunchReconnectOptOuts(store.getSshTargets?.() ?? [])
  await reconciler.request()
  const environments = isActive() ? await listEnvironments(getUserDataPath()) : []
  await Promise.all(
    environments.map(async (environment) => {
      if (
        isActive() &&
        !isRuntimeEnvironmentManuallyDisconnected(environment.id) &&
        !isGatedOffWslHost(environment)
      ) {
        const owner = await getRuntimeEnvironmentStatusOwner(getUserDataPath(), environment.id)
        if (isActive() && !isRuntimeEnvironmentManuallyDisconnected(environment.id)) {
          owner.activate()
        }
      }
    })
  )
}
