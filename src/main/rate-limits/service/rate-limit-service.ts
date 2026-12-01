import { refreshTerminalQuotas } from './service-terminal-quota-refresh'
import type { BrowserWindow } from 'electron'
import { AGY_HOST_SELECTION } from '../../antigravity/agy-account-selection'
import { hasMiniMaxSessionCookie } from '../../minimax/minimax-cookie-store'
import { hasMiniMaxApiKey } from '../../minimax/minimax-api-key-store'
import { hasZcodePlanApiKey } from '../../zcode/zcode-plan-api-key-store'
import { RateLimitServiceTargetUsageRead } from './service-target-usage-read'
import {
  type CodexAccountSelectionTarget,
  normalizeCodexAccountSelectionTarget
} from '../../../shared/agent-accounts/codex/codex-selection-lane'
import {
  MIN_REFETCH_MS,
  type CodexHomePathResolver,
  type KimiHomeResolver,
  type ClaudeAuthPreparationResolver,
  type OpenCodeGoRateLimitConfig,
  type MiniMaxRateLimitConfig,
  type ClaudeOAuthUsageEnabledResolver,
  type MuseUsageEnabledResolver,
  type ZcodePlanRateLimitConfig,
  type InactiveCodexAccountInfo
} from './service-types'
import {
  type ClaudeAccountSelectionTarget,
  normalizeClaudeAccountSelectionTarget
} from '../../claude-accounts/selection/runtime-selection'
import type { InactiveClaudeAccount } from '../providers/claude/claude-managed-account-usage'
import type {
  DevinQuotaReading,
  RateLimitState
} from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { AntigravityUsageReading } from '../../../shared/agent-usage/rate-limits/antigravity-usage'
import type { NetworkProxySettings } from '../../../shared/network/network-proxy'

function matchesAntigravityLogin(reading: AntigravityUsageReading): boolean {
  const selected = AGY_HOST_SELECTION.current()
  return (
    !selected || AGY_HOST_SELECTION.email(selected)?.toLowerCase() === reading.email.toLowerCase()
  )
}

export class RateLimitService extends RateLimitServiceTargetUsageRead {
  private lastOwnerReturnAt = Number.NEGATIVE_INFINITY
  private disabledTuiAgents: RateLimitState['disabledTuiAgents']
  private antigravityUsage: AntigravityUsageReading | null = null
  private devinQuota: DevinQuotaReading | null = null

  setDevinQuota(reading: DevinQuotaReading | null): void {
    if (reading === this.devinQuota) {
      return
    }
    if (
      reading &&
      (this.disabledTuiAgents?.includes('devin') ||
        reading.updatedAt < (this.devinQuota?.updatedAt ?? 0))
    ) {
      return
    }
    this.devinQuota = reading
    this.pushToRenderer()
  }

  setAntigravityUsage(reading: AntigravityUsageReading | null, refreshed = false): void {
    const previous = this.antigravityUsage
    if (
      reading === previous ||
      (reading &&
        (this.disabledTuiAgents?.includes('antigravity') || !matchesAntigravityLogin(reading)))
    ) {
      return
    }
    if (reading && previous && reading.email === previous.email) {
      if (reading.updatedAt < previous.updatedAt) {
        return
      }
      if (
        !refreshed &&
        reading.updatedAt - previous.updatedAt < 60_000 &&
        JSON.stringify(reading.buckets) === JSON.stringify(previous.buckets)
      ) {
        return
      }
    }
    this.antigravityUsage = reading
    this.pushToRenderer()
  }

  setDisabledTuiAgents(agents: NonNullable<RateLimitState['disabledTuiAgents']>): void {
    this.disabledTuiAgents = agents
    if (agents.includes('antigravity')) {
      this.antigravityUsage = null
    }
    if (agents.includes('devin')) {
      this.devinQuota = null
    }
    this.pushToRenderer()
  }

  protected override async runFetchAllCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    const disabled = this.disabledTuiAgents
    const fullCycle = super.runFetchAllCycle(signal, options)
    if (!options?.force || !disabled) {
      return fullCycle
    }
    await Promise.all([fullCycle, refreshTerminalQuotas(this, disabled, signal)])
  }

  refreshOnOwnerReturn(): Promise<void> {
    const now = Date.now()
    const elapsed = now - this.lastOwnerReturnAt
    // Admit and restamp after a backward clock change.
    if (elapsed >= 0 && elapsed < MIN_REFETCH_MS) {
      return Promise.resolve()
    }
    this.lastOwnerReturnAt = now
    return this.refreshIfWatched()
  }

  setCodexHomePathResolver(resolver: CodexHomePathResolver): void {
    this.codexHomePathResolver = resolver
  }

  setCodexFetchTarget(target?: CodexAccountSelectionTarget): void {
    this.codexFetchTarget = normalizeCodexAccountSelectionTarget(target)
  }

  setKimiHomeResolver(resolver: KimiHomeResolver): void {
    this.kimiHomeResolver = resolver
  }

  setClaudeAuthPreparationResolver(resolver: ClaudeAuthPreparationResolver): void {
    this.claudeAuthPreparationResolver = resolver
  }

  setClaudeFetchTarget(target?: ClaudeAccountSelectionTarget): void {
    this.claudeFetchTarget = normalizeClaudeAccountSelectionTarget(target)
  }

  setOpenCodeGoConfigResolver(
    resolver: () => OpenCodeGoRateLimitConfig,
    apiKeyResolver?: () => string | null | Promise<string | null>
  ): void {
    this.openCodeGoConfigResolver = resolver
    this.openCodeGoApiKeyResolver = apiKeyResolver ?? null
  }

  setMiniMaxConfigResolver(
    resolver: () => MiniMaxRateLimitConfig | Promise<MiniMaxRateLimitConfig>
  ): void {
    this.miniMaxConfigResolver = resolver
  }

  setZcodePlanConfigResolver(
    resolver: () => ZcodePlanRateLimitConfig | Promise<ZcodePlanRateLimitConfig>
  ): void {
    this.zcodePlanConfigResolver = resolver
  }

  setClaudeOAuthUsageEnabledResolver(resolver: ClaudeOAuthUsageEnabledResolver): void {
    this.claudeOAuthUsageEnabledResolver = resolver
  }

  // Retain only readings actually received from the terminal feed.
  discardClaudeOAuthUsage(): void {
    this.claudeUsageAbortController.abort()
    this.claudeUsageAbortController = new AbortController()
    this.claudeFetchGeneration += 1
    this.inactiveClaudeAccountsGeneration += 1
    this.inactiveClaudeCache.clear()
    this.inactiveClaudeFetching.clear()
    this.lastInactiveClaudeFetchAt = 0
    this.lastClaudeCheckCompletedAt = null
    this.activeFailureStreakByProvider.claude = 0
    this.updateState({ ...this.state, claude: this.claudeUsageWithoutOAuth() })
    if (!this.lastClaudeAuthSnapshot) {
      void this.fetchClaudeOnly({ force: true })
    }
  }

  setMuseUsageEnabledResolver(resolver: MuseUsageEnabledResolver): void {
    this.museUsageEnabledResolver = resolver
  }

  setNetworkProxySettingsResolver(resolver: () => NetworkProxySettings): void {
    this.networkProxySettingsResolver = resolver
  }

  setInactiveClaudeAccountsResolver(resolver: () => InactiveClaudeAccount[]): void {
    this.inactiveClaudeAccountsResolver = resolver
    this.inactiveClaudeAccountsGeneration += 1
  }

  setInactiveCodexAccountsResolver(resolver: () => InactiveCodexAccountInfo[]): void {
    this.inactiveCodexAccountsResolver = resolver
    this.inactiveCodexAccountsGeneration += 1
    this.pruneInactiveCodexState()
  }
  attach(mainWindow: BrowserWindow): void {
    this.detachWindowListeners?.()
    this.mainWindow = mainWindow
    const refreshOnResume = (): void => {
      void this.refreshIfWatched()
    }
    // Replacing windows must also detach the old closed listener.
    const detachWindowListeners = (): void => {
      mainWindow.removeListener('focus', refreshOnResume)
      mainWindow.removeListener('show', refreshOnResume)
      mainWindow.removeListener('restore', refreshOnResume)
      mainWindow.removeListener('closed', onClosed)
    }
    const onClosed = (): void => {
      detachWindowListeners()
      if (this.detachWindowListeners === detachWindowListeners) {
        this.detachWindowListeners = null
      }
      if (this.mainWindow === mainWindow) {
        this.mainWindow = null
      }
    }
    mainWindow.on('focus', refreshOnResume)
    mainWindow.on('show', refreshOnResume)
    mainWindow.on('restore', refreshOnResume)
    mainWindow.on('closed', onClosed)
    this.detachWindowListeners = detachWindowListeners
    // Quota probes spawn CLIs/use network; defer past first paint, then show/focus refresh.
    this.scheduleDeferredStartupRefresh()
  }

  /** Counts a paired client's usage stream so polls run without a focused window; returns its release. */
  addUsageViewer(): () => void {
    this.usageViewers += 1
    let released = false
    return () => {
      if (!released) {
        released = true
        this.usageViewers -= 1
      }
    }
  }

  start(options: { fetchImmediately?: boolean } = {}): void {
    this.publicationStopped = false
    if (options.fetchImmediately !== false) {
      this.clearDeferredStartupRefresh()
      void this.fetchAll()
    } else {
      this.scheduleDeferredStartupRefresh()
      // Passive terminal usage needs account attribution even without a usage viewer.
      if (!this.isClaudeOAuthUsageEnabled()) {
        void this.fetchClaudeOnly({ force: true })
      }
    }
    this.startTimer()
  }

  stop(): void {
    this.publicationStopped = true
    this.abortActiveFetchCycle()
    this.clearQueuedFetches()
    this.inactiveClaudeFetching.clear()
    this.inactiveCodexFetching.clear()
    this.resolveAndClearFetchIdleWaiters()
    this.stopTimer()
    this.clearDeferredStartupRefresh()
    this.detachWindowListeners?.()
    this.detachWindowListeners = null
    this.mainWindow = null
  }

  async getState(): Promise<RateLimitState> {
    const [minimaxCookieConfigured, minimaxApiKeyConfigured, zcodePlanApiKeyConfigured] =
      await Promise.all([hasMiniMaxSessionCookie(), hasMiniMaxApiKey(), hasZcodePlanApiKey()])
    this.pruneInactiveClaudeState()
    this.pruneInactiveCodexState()
    return {
      ...this.state,
      disabledTuiAgents: this.disabledTuiAgents,
      devinQuota: currentDevinQuota(this.devinQuota),
      antigravityUsage:
        this.antigravityUsage && matchesAntigravityLogin(this.antigravityUsage)
          ? this.antigravityUsage
          : null,
      // Filesystem-stored cookie presence keeps MiniMax visible across renderer reloads.
      minimaxCookieConfigured,
      minimaxApiKeyConfigured,
      zcodePlanApiKeyConfigured,
      opencodeGoApiKeyConfigured: this.openCodeGoApiKeyConfigured,
      grokAuthConfigured: this.grokAuthConfigured,
      cursorAuthConfigured: this.cursorAuthConfigured,
      claudeTarget: this.claudeFetchTarget,
      codexTarget: this.codexFetchTarget,
      inactiveClaudeAccounts: this.buildInactiveArray(
        this.inactiveClaudeCache,
        this.inactiveClaudeFetching
      ),
      inactiveCodexAccounts: this.buildInactiveArray(
        this.inactiveCodexCache,
        this.inactiveCodexFetching
      ),
      antigravityAccounts: []
    }
  }
}

function currentDevinQuota(reading: DevinQuotaReading | null): DevinQuotaReading | null {
  if (!reading) {
    return null
  }
  const now = Date.now()
  const current = (window: DevinQuotaReading['daily']) =>
    window?.resetsAt != null && window.resetsAt <= now ? null : window
  const daily = current(reading.daily)
  const weekly = current(reading.weekly)
  return daily || weekly ? { ...reading, daily, weekly } : null
}
