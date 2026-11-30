import { advanceRuntimeEnvironmentCapabilityIncarnation } from './runtime-environment-capability-evidence'
import { closeRemoteRuntimeRequestConnection } from './runtime-environment-request-connections'
import { advanceRuntimeEnvironmentTransportGeneration } from './runtime-environment-transport-generation'

export { listRuntimeEnvironmentTransportIds } from './runtime-environment-request-connections'

/** Closes every socket held for this server and fences out the answers of dials still in flight. */
export function retireRemoteRuntimeTransports(environmentId: string): void {
  advanceRuntimeEnvironmentCapabilityIncarnation(environmentId)
  advanceRuntimeEnvironmentTransportGeneration(environmentId)
  closeRemoteRuntimeRequestConnection(environmentId)
}
