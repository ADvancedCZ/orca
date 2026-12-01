import { useMemo } from 'react'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import { readNativeDetectedAgents } from '@/store/slices/agent-inventory/local-detected-agent-store-state'
import { useAppStateValueWithHostStatuses } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { chatProviderAgents } from '@/runtime/native-chat/agent-catalogs/chat-provider-agents'
import { chatProgramInstalled } from '../../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import { agentLaunchRouteStoreFor } from '../routing/agent-launch-route-input'
import { useChatProgramFacts } from './host-chat-program-acquisition'
import { readChatProgram, resolveChatProgramContext } from './host-chat-program'
import { useDetectedAgents, type AgentDetectionTarget } from './useDetectedAgents'

/** Settings and Usage both include installed chat programs whose CLI is absent. */
export function useInstalledAgentCatalog(target: AgentDetectionTarget | undefined) {
  const detection = useDetectedAgents(target, 'all')
  const detected = detection.detectedIds
  const installedHere = useAppStateValue(readNativeDetectedAgents)
  const workspace =
    target?.kind === 'runtime'
      ? { kind: 'git-worktree' as const, runtimeEnvironmentId: target.environmentId }
      : { kind: 'floating' as const }
  const supportsChat = !!target && target.kind !== 'ssh'
  useChatProgramFacts(workspace, supportsChat)
  const chatOnlyKey = useAppStateValueWithHostStatuses((appState, statuses) => {
    if (!supportsChat) {
      return ''
    }
    const context = resolveChatProgramContext(
      agentLaunchRouteStoreFor(appState, statuses),
      workspace
    )
    const selectedDetected = target.kind === 'runtime' ? detected : installedHere
    return chatProviderAgents(context.executionHostId, statuses)
      .filter(
        (agent) =>
          !selectedDetected?.includes(agent) &&
          chatProgramInstalled(readChatProgram(statuses, agent, context, selectedDetected))
      )
      .join(' ')
  })
  const chatOnly = useMemo(() => new Set(chatOnlyKey.split(' ').filter(Boolean)), [chatOnlyKey])
  const installedAgents = useMemo(
    () =>
      getAgentCatalog().filter((agent) => detected?.includes(agent.id) || chatOnly.has(agent.id)),
    [detected, chatOnly]
  )
  return { detection, installedHere, workspace, chatOnly, installedAgents }
}
