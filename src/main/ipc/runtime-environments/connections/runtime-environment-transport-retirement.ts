import { advanceRuntimeEnvironmentCapabilityIncarnation } from './runtime-environment-capability-evidence'
import {
  closeRemoteRuntimeRequestConnection,
  closeRemoteRuntimeSharedControlConnection,
  retireRuntimeEnvironmentStatusOwner
} from './runtime-environment-request-connections'
import { advanceRuntimeEnvironmentTransportGeneration } from './runtime-environment-transport-generation'
import { runEveryStep } from './run-every-cleanup'

export { listRuntimeEnvironmentTransportIds } from './runtime-environment-request-connections'

/** Closes every socket held for this server and fences out the answers of dials still in flight.
 *  Each close drops its cache entry before closing, so the later steps skip what an earlier one
 *  already took, and one throwing close leaves no other socket open. */
export function retireRemoteRuntimeTransports(environmentId: string): void {
  runEveryStep([
    () => advanceRuntimeEnvironmentCapabilityIncarnation(environmentId),
    () => advanceRuntimeEnvironmentTransportGeneration(environmentId),
    () => retireRuntimeEnvironmentStatusOwner(environmentId),
    () => closeRemoteRuntimeSharedControlConnection(environmentId),
    () => closeRemoteRuntimeRequestConnection(environmentId)
  ])
}
