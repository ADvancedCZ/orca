import type {
  RemoteServerUpdateInstallResult,
  RemoteServerUpdaterSnapshot
} from '../host-catalog/remote-server-update'
import type { UpdateStatus } from '../../updater/update-status-types'

type InstallFailureProbeTransport = {
  getUpdaterStatus: (
    environmentId: string,
    timeoutMs?: number
  ) => Promise<RemoteServerUpdaterSnapshot>
}

/** Install RPC accepts before installer runs; expose failure on either the original runtime or a rolled-back incumbent matching targetVersion. */
export async function readRemoteServerInstallFailure(
  environmentId: string,
  transport: InstallFailureProbeTransport,
  install: RemoteServerUpdateInstallResult,
  runtime: { runtimeId: string },
  timeoutMs?: number
): Promise<Extract<UpdateStatus, { state: 'error' }> | null> {
  const sameRuntime = runtime.runtimeId === install.runtimeId
  // Why: without an explicit deadline this inherits the RPC client's 15s default and can outlast the caller's own wait.
  const snapshot = await transport.getUpdaterStatus(environmentId, timeoutMs)
  if (snapshot.status.state !== 'error') {
    return null
  }
  if (sameRuntime) {
    return snapshot.runtimeId === install.runtimeId ? snapshot.status : null
  }
  if (
    snapshot.runtimeId === runtime.runtimeId &&
    snapshot.status.failurePhase === 'install' &&
    snapshot.status.version === install.targetVersion
  ) {
    return snapshot.status
  }
  return null
}
