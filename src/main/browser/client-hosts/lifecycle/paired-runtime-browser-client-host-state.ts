import type { BrowserClientPageAuthorityIdentity } from '../../client-pages/execution/browser-client-page-command-executor-dependencies'
import { getBrowserClientHostId } from './browser-client-host-id'
import { noteRuntimeEnvironmentTransportPublished } from '../../../ipc/runtime-environments/connections/runtime-environment-transport-publication'

export type ClientHostRouteIdentity = BrowserClientPageAuthorityIdentity & {
  orcaProfileId: string
  /** Pairs with `authorityConnectionIdentity` and `pairingAuthorityConnectionIdentity`. */
  executionHostIdentity: string
  /** Pairs with `legacyAuthorityConnectionIdentity`, naming the partition an older build populated. */
  legacyExecutionHostIdentity: string
  storageScope: string
}

let activeOrcaProfileId: string | null = null
// Storage operations need a route identity even without an open page.
export const clientHostRouteIdentities = new Map<string, ClientHostRouteIdentity>()
let hostPageQuery: ((environmentId: string, browserPageId: string) => boolean) | null = null
let hostRetirement: ((environmentId: string, error: Error) => Promise<boolean>) | null = null

export function configurePairedRuntimeBrowserClientHostsForOrcaProfile(options: {
  orcaProfileId: string
}): void {
  if (activeOrcaProfileId && activeOrcaProfileId !== options.orcaProfileId) {
    throw new Error('paired_runtime_browser_client_host_profile_conflict')
  }
  activeOrcaProfileId = options.orcaProfileId
}

export function getActivePairedRuntimeBrowserOrcaProfileId(): string | null {
  return activeOrcaProfileId
}

export function getPairedRuntimeBrowserClientRouteIdentity(
  environmentId: string
): ClientHostRouteIdentity | null {
  return clientHostRouteIdentities.get(environmentId) ?? null
}

export function pairedRuntimeBrowserClientHostId(environmentId: string): string | null {
  return clientHostRouteIdentities.has(environmentId) ? getBrowserClientHostId() : null
}

export function registerPairedRuntimeBrowserClientHostPageQuery(
  query: (environmentId: string, browserPageId: string) => boolean
): void {
  hostPageQuery = query
}

export function registerPairedRuntimeBrowserClientHostRetirement(
  retire: (environmentId: string, error: Error) => Promise<boolean>
): void {
  hostRetirement = retire
}

/** Queues the environment's host retirement now, synchronously, so a same-ID re-add that resolves
 *  later queues its new host behind it; null when no host was ever loaded. */
export function retireLoadedPairedRuntimeBrowserClientHostEnvironment(
  environmentId: string,
  error: Error
): Promise<boolean> | null {
  return hostRetirement ? hostRetirement(environmentId, error) : null
}

// Advanced only by retirement and never reset, so a start that began before a retirement is
// recognised however the server is re-added. One number per server id retired in this process.
const routeRetirements = new Map<string, number>()

export function pairedRuntimeBrowserClientHostRouteEpoch(environmentId: string): number {
  return routeRetirements.get(environmentId) ?? 0
}

/** Withdraws the route now and voids every start that began before this call. */
export function retirePairedRuntimeBrowserClientHostRoute(environmentId: string): boolean {
  routeRetirements.set(environmentId, pairedRuntimeBrowserClientHostRouteEpoch(environmentId) + 1)
  return clientHostRouteIdentities.delete(environmentId)
}

/** Publishes a started host's route unless its server was retired (removed or re-paired) after
 *  the start began: an old start never becomes authoritative over a removal or a same-ID
 *  replacement, whose start begins after the retirement. */
export function publishPairedRuntimeBrowserClientHostRoute(
  environmentId: string,
  identity: ClientHostRouteIdentity,
  startedAtEpoch: number
): 'retired' | 'unchanged' | 'changed' {
  if (pairedRuntimeBrowserClientHostRouteEpoch(environmentId) !== startedAtEpoch) {
    return 'retired'
  }
  const previous = clientHostRouteIdentities.get(environmentId)
  clientHostRouteIdentities.set(environmentId, identity)
  noteRuntimeEnvironmentTransportPublished(environmentId)
  return JSON.stringify(previous) === JSON.stringify(identity) ? 'unchanged' : 'changed'
}

export function listPairedRuntimeBrowserClientHostEnvironmentIds(): Iterable<string> {
  return clientHostRouteIdentities.keys()
}

export function hasLoadedPairedRuntimeBrowserClientHosts(): boolean {
  return hostPageQuery !== null
}

export function pairedRuntimeBrowserClientHostsPage(
  environmentId: string,
  browserPageId: string
): boolean {
  return hostPageQuery ? hostPageQuery(environmentId, browserPageId) : false
}
