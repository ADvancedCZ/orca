import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import { filterEnabledTuiAgents } from '../../../../../shared/agent-launch/catalog/tui-agent-selection'
import type {
  ProviderRateLimits,
  RateLimitState
} from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { StatusBarItem } from '../../../../../shared/ui-chrome/ui-chrome-types'
import { isStatusBarItemAvailable } from './status-bar-agent-gating'
import {
  getVisibleUsageProvider,
  type UsageProviderSettings
} from './status-bar-provider-visibility'
import { isOwnerNotSetUpPlaceholder } from '../usage/owner-usage-rate-limits'

const PROVIDERS = [
  'claude',
  'codex',
  'antigravity',
  'opencode-go',
  'kimi',
  'minimax',
  'grok',
  'cursor',
  'zcode',
  'muse'
] as const

export function enabledAgentUsageRoster(
  rateLimits: RateLimitState,
  settings: Partial<UsageProviderSettings>,
  disabled: readonly TuiAgent[] | undefined,
  statusBarItems: readonly StatusBarItem[],
  detectedAgentIds: TuiAgent[] | null,
  installedAgentIds: readonly TuiAgent[]
) {
  const hasOwnerRoster =
    disabled !== undefined && (detectedAgentIds !== null || installedAgentIds.length > 0)
  // An older remote host or an unloaded inventory falls back to configured chips instead of hiding usage.
  const enabled = hasOwnerRoster ? filterEnabledTuiAgents(installedAgentIds, disabled) : null
  const chips: ProviderRateLimits[] = []
  const panelProviders: ProviderRateLimits[] = []
  const meteredAgents = new Set<TuiAgent>()
  const agentLabels = new Map<ProviderRateLimits['provider'], TuiAgent>()
  for (const provider of PROVIDERS) {
    // MiniMax is a standalone billing plan. OpenCode Go can be used by either OpenCode CLI.
    const agent =
      provider === 'minimax'
        ? null
        : provider === 'opencode-go'
          ? (enabled?.find((id) => id === 'opencode' || id === 'opencode2') ?? 'opencode')
          : provider
    const cursorIde =
      provider === 'cursor' && rateLimits.cursorAuthConfigured && !disabled?.includes('cursor')
    if (enabled && agent && !enabled.includes(agent) && !cursorIde) {
      continue
    }
    const snapshot = rateLimits[provider === 'opencode-go' ? 'opencodeGo' : provider]
    const visible = getVisibleUsageProvider(provider, snapshot, settings)
    const available =
      provider === 'cursor' ||
      (provider === 'zcode' && rateLimits.zcodePlanApiKeyConfigured) ||
      isStatusBarItemAvailable(provider, detectedAgentIds)
    if (visible && available && statusBarItems.includes(provider)) {
      chips.push(visible)
    }
    const panelSnapshot = visible ?? snapshot
    if (enabled && panelSnapshot && (agent || visible)) {
      panelProviders.push(panelSnapshot)
      if (agent) {
        meteredAgents.add(agent)
        agentLabels.set(provider, agent)
      }
    }
  }
  chips.sort(
    (a, b) => Number(isOwnerNotSetUpPlaceholder(a)) - Number(isOwnerNotSetUpPlaceholder(b))
  )
  const otherAgents = enabled ? enabled.filter((agent) => !meteredAgents.has(agent)) : []
  const hasObservedReading = (agent: TuiAgent) => agent === 'devin' && !!rateLimits.devinQuota
  otherAgents.sort((a, b) => Number(hasObservedReading(b)) - Number(hasObservedReading(a)))
  return {
    chips,
    panelProviders: enabled ? panelProviders : chips,
    agentLabels,
    otherAgents,
    hasOwnerRoster
  }
}
