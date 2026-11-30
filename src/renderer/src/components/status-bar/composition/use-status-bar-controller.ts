import { runWithFinally } from '@/lib/run-with-finally'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useFloatingWorkspaceShortcutLabel } from '@/lib/keyboard/with-shortcut-hint'
import { useAppStore } from '../../../store/index'
import { selectFloatingWorkspaceHasUnread } from '../../../store/workspaces/floating/floating-workspace-unread-selector'
import type { ProviderRateLimits } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { normalizeUsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import { normalizeStatusBarUsageMode } from '../../../../../shared/status-bar/status-bar-usage-mode'
import { enabledAgentUsageRoster } from './enabled-agent-usage-roster'
import { isUsageEmptyState } from './status-bar-provider-visibility'
import {
  getUsageProviderAccountsSectionId,
  usageRowSignInOpensSettings
} from '../usage/usage-provider-settings-target'
import { useStatusBarMenuFocusHandoff } from '../usage/ProviderDetailsMenu'
import { CLOSE_ALL_CONTEXT_MENUS_EVENT } from '@/lib/overlay-interaction/close-all-context-menus'
import {
  getUsageOwnerHostScope,
  useOwnerUsageRateLimits
} from '../usage/use-owner-usage-rate-limits'
import { useTranslate } from '@/i18n/use-translate'

export function useStatusBarController(floatingTerminalOpen: boolean) {
  const t = useTranslate()
  const floatingTerminalShortcut = useFloatingWorkspaceShortcutLabel('floatingTerminal.toggle')
  const localRateLimits = useAppStore((s) => s.rateLimits)
  // Why: with a remote account owner the agents run there, so its usage is the one to show.
  const ownerUsage = useOwnerUsageRateLimits(localRateLimits)
  const { rateLimits, remoteOwner, refreshRemote } = ownerUsage
  const remoteOwned = remoteOwner !== null
  const settings = useAppStore((s) => s.settings)
  const refreshRateLimits = useAppStore((s) => s.refreshRateLimits)
  const openSettingsTarget = useAppStore((s) => s.openSettingsTarget)
  const openSettingsPage = useAppStore((s) => s.openSettingsPage)
  const usagePercentageDisplay = normalizeUsagePercentageDisplay(
    useAppStore((s) => s.usagePercentageDisplay)
  )
  const statusBarUsageMode = normalizeStatusBarUsageMode(useAppStore((s) => s.statusBarUsageMode))
  const setStatusBarUsageMode = useAppStore((s) => s.setStatusBarUsageMode)
  const [usageMenuOpen, setUsageMenuOpen] = useState(false)
  const usageMenuFocusHandoff = useStatusBarMenuFocusHandoff()
  const statusBarVisible = useAppStore((s) => s.statusBarVisible)
  const statusBarItems = useAppStore((s) => s.statusBarItems)
  const recordFeatureInteraction = useAppStore((s) => s.recordFeatureInteraction)
  // Why: reuse the floating-button's unread dot so activity shows for either trigger location (see FloatingTerminalToggleButton).
  const hasFloatingUnread = useAppStore(selectFloatingWorkspaceHasUnread)
  const floatingTerminalEnabled = settings?.floatingTerminalEnabled === true
  const floatingTerminalTriggerLocation =
    settings?.floatingTerminalTriggerLocation ?? 'floating-button'
  // Why: gate per-CLI bars on PATH detection so an uninstalled agent isn't shown a noisy empty bar (auto re-shows when installed).
  const localDetectedAgentIds = useAppStore((s) => s.detectedAgentIds)
  // Why: PATH detection describes this viewer, not the remote host whose bars are shown.
  const detectedAgentIds = remoteOwned ? null : localDetectedAgentIds
  const ensureDetectedAgents = useAppStore((s) => s.ensureDetectedAgents)
  // Why: pet segment is driven purely by experimentalPet, not statusBarItems, to avoid double-toggling the surface (see design doc).
  const petEnabled = useAppStore((s) => s.settings?.experimentalPet === true)
  const toggleStatusBarItem = useAppStore((s) => s.toggleStatusBarItem)
  const usageEmptyStateDismissed = useAppStore((s) => s.usageEmptyStateDismissed)
  const mountedRef = useRef(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 })
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const closeMenu = (): void => setMenuOpen(false)
    window.addEventListener(CLOSE_ALL_CONTEXT_MENUS_EVENT, closeMenu)
    return () => window.removeEventListener(CLOSE_ALL_CONTEXT_MENUS_EVENT, closeMenu)
  }, [])

  // Why: detect agents on mount so per-CLI usage bars hide when the CLI isn't installed; the slice dedupes concurrent callers.
  useEffect(() => {
    void ensureDetectedAgents()
  }, [ensureDetectedAgents])

  const refreshDetectedAgents = useAppStore((s) => s.refreshDetectedAgents)
  const handleRefresh = useCallback(async () => {
    if (isRefreshing || getUsageOwnerHostScope(remoteOwner) === null) {
      return
    }
    setIsRefreshing(true)
    await runWithFinally(
      async () => {
        // Why: re-run PATH detection so a freshly-installed/removed CLI's bar appears/hides without restarting Orca.
        await Promise.all([
          (refreshRemote ?? refreshRateLimits)(),
          refreshDetectedAgents(undefined, { wakeWslDistro: true, userInitiated: true })
        ])
      },
      () => {
        if (mountedRef.current) {
          setIsRefreshing(false)
        }
      }
    )
  }, [isRefreshing, remoteOwner, refreshRemote, refreshRateLimits, refreshDetectedAgents])

  if (!statusBarVisible) {
    return null
  }

  const { claude, codex, opencodeGo, kimi, minimax, grok, cursor, zcode } = rateLimits
  const muse = rateLimits.muse

  // Use owner-specific durable setup flags; viewer credentials cannot establish remote configuration.
  const usageSettings = {
    ...(remoteOwned ? {} : settings),
    minimaxCookieConfigured: rateLimits.minimaxCookieConfigured,
    minimaxApiKeyConfigured: rateLimits.minimaxApiKeyConfigured,
    opencodeGoApiKeyConfigured: rateLimits.opencodeGoApiKeyConfigured,
    grokAuthConfigured: rateLimits.grokAuthConfigured,
    cursorAuthConfigured: rateLimits.cursorAuthConfigured,
    zcodePlanApiKeyConfigured: rateLimits.zcodePlanApiKeyConfigured
  }
  const disabledAgents = remoteOwned ? rateLimits.disabledTuiAgents : settings?.disabledTuiAgents
  const roster = enabledAgentUsageRoster(
    rateLimits,
    usageSettings,
    disabledAgents,
    statusBarItems,
    detectedAgentIds
  )
  const showSsh = statusBarItems.includes('ssh')
  const showResourceUsage = statusBarItems.includes('resource-usage')
  const showPorts = statusBarItems.includes('ports')
  const showGitBlame = statusBarItems.includes('git-blame')
  const showFloatingTerminalToggle =
    floatingTerminalEnabled && floatingTerminalTriggerLocation === 'status-bar'
  const hasVisibleUsageMeters = roster.chips.length > 0
  const hasUsageRoster =
    hasVisibleUsageMeters || roster.panelProviders.length > 0 || roster.otherAgents.length > 0
  const anyVisible = hasUsageRoster || showResourceUsage
  const isEmptyUsageState = !roster.hasOwnerRoster && isUsageEmptyState(rateLimits, usageSettings)
  const showEmptyUsageCta = isEmptyUsageState && !usageEmptyStateDismissed
  const anyFetching =
    claude?.status === 'fetching' ||
    codex?.status === 'fetching' ||
    opencodeGo?.status === 'fetching' ||
    kimi?.status === 'fetching' ||
    minimax?.status === 'fetching' ||
    grok?.status === 'fetching' ||
    cursor?.status === 'fetching' ||
    zcode?.status === 'fetching' ||
    muse?.status === 'fetching'

  const floatingTerminalActionLabel = floatingTerminalOpen
    ? t('auto.components.status.bar.floatingWorkspace.minimize', 'Minimize Floating Workspace')
    : t('auto.components.status.bar.floatingWorkspace.show', 'Show Floating Workspace')
  const showFloatingWorkspaceAttentionDot = !floatingTerminalOpen && hasFloatingUnread

  const hostScope = getUsageOwnerHostScope(remoteOwner)
  const handleUsageDetails = (): void => {
    if (!hostScope) {
      return
    }
    setUsageMenuOpen(false)
    openSettingsTarget({ pane: 'stats', repoId: null, hostScope })
    openSettingsPage()
  }
  const handleOpenProviderAccounts = (provider: ProviderRateLimits['provider'] | null): void => {
    if (!hostScope) {
      return
    }
    const sectionId = provider ? getUsageProviderAccountsSectionId(provider) : null
    // Why: a placeholder for a CLI-owned provider still leads to the host's accounts.
    if (provider && !sectionId && !remoteOwner) {
      return
    }
    setUsageMenuOpen(false)
    openSettingsTarget({
      pane: 'accounts',
      repoId: null,
      hostScope,
      ...(sectionId ? { sectionId } : {})
    })
    openSettingsPage()
  }
  const canSignInFromUsageRow = (provider: ProviderRateLimits['provider']): boolean =>
    hostScope !== null && usageRowSignInOpensSettings(provider, settings)
  const handleUsageMenuOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) {
      usageMenuFocusHandoff.reset()
      recordFeatureInteraction('usage-tracking')
    }
    setUsageMenuOpen(nextOpen)
  }

  return {
    anyFetching,
    anyVisible,
    canSignInFromUsageRow,
    detectedAgentIds,
    floatingTerminalActionLabel,
    floatingTerminalShortcut,
    handleManageAccounts: () => handleOpenProviderAccounts(null),
    handleOpenProviderAccounts,
    handleRefresh,
    handleUsageDetails,
    handleUsageMenuOpenChange,
    hasVisibleUsageMeters,
    isEmptyUsageState,
    isRefreshing,
    menuOpen,
    menuPoint,
    ownerUsage,
    petEnabled,
    recordFeatureInteraction,
    remoteOwner,
    roster,
    hasUsageRoster,
    setMenuOpen,
    setMenuPoint,
    setStatusBarUsageMode,
    showEmptyUsageCta,
    showFloatingTerminalToggle,
    showFloatingWorkspaceAttentionDot,
    showGitBlame,
    showPorts,
    showResourceUsage,
    showSsh,
    statusBarItems,
    statusBarUsageMode,
    toggleStatusBarItem,
    usageMenuFocusHandoff,
    usageMenuOpen,
    usagePercentageDisplay
  }
}

export type StatusBarController = NonNullable<ReturnType<typeof useStatusBarController>>
