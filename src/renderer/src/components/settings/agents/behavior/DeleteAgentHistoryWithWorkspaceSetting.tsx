import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import { useRuntimeHostStatusSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { runtimeTargetForOwnerEnvironment } from '@/runtime/rpc/targets/runtime-client-target'
import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'
import type { HostOwnedSettingKey } from '../../../../../../shared/settings/host-owned-settings'
import { WORKSPACE_CLEANUP_AGENT_TRANSCRIPT_BACKFILL_CAPABILITY } from '../../../../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'
import { errorMessage } from '../../../../../../shared/errors/error-message'
import { Button } from '../../../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../ui/tooltip'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../../ui/dialog'
import { SettingsBadge, SettingsSwitchRow } from '../../form-controls/SettingsFormControls'
import { SettingsTitleWithBadge } from '../../form-controls/SettingsTitleWithBadge'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import type { SettingsHostScope } from '../../host-scope/settings-host-scope'
import { useHostSetting, useSettingsHostLabel } from '../../host-scope/use-host-setting'
import { formatBytes } from '../../../../../../shared/text/format-bytes'
import {
  getDeleteAgentHistorySearchEntry,
  getDeleteOrcaChatsSearchEntry
} from './delete-agent-history-search'
import { useCodexHistoryDiskUsage } from './use-codex-history-disk-usage'
import { matchesSettingsSearch } from '../../search/settings-search'
import {
  DeleteAgentHistoryBackfillDialog,
  type DeleteAgentHistoryBackfillSource
} from './DeleteAgentHistoryBackfillDialog'
import {
  clearDeleteAgentHistoryTurnOn,
  getPendingDeleteAgentHistoryTurnOn,
  subscribeDeleteAgentHistoryTurnOn,
  type DeleteAgentHistoryBackfillRequest,
  type DeleteAgentHistoryBackfillUsage
} from './delete-agent-history-turn-on-request'

type HistorySettingProps = { hostScope: SettingsHostScope; settings: GlobalSettings }

/** The host that owns the workspaces deletes their chat history, so each switch reads and writes that host. */
export function DeleteAgentHistoryWithWorkspaceSetting(
  props: HistorySettingProps
): React.JSX.Element {
  const scopeKey =
    props.hostScope.target.kind === 'environment' ? props.hostScope.target.environmentId : 'local'
  return (
    <>
      <DeleteOrcaChatsSwitch {...props} />
      <DeleteCliHistorySwitch key={scopeKey} {...props} />
    </>
  )
}

function DeleteOrcaChatsSwitch(props: HistorySettingProps): React.JSX.Element {
  const t = useTranslate()
  return (
    <HistoryDeletionSwitch
      {...props}
      settingKey="deleteOrcaChatsWithWorkspace"
      search={getDeleteOrcaChatsSearchEntry()}
      // An older host has only the combined switch: keep it visible so it can still be turned off.
      whenUnsupported={<LegacyCombinedHistorySwitch {...props} />}
      badge={t('components.settings.agents.deleteHistoryWithWorkspace.recommended', 'Recommended')}
      confirmTitle={t(
        'components.settings.agents.deleteHistoryWithWorkspace.orcaConfirmTitle',
        'Delete Orca chats from deleted workspaces?'
      )}
      confirmDescription={t(
        'components.settings.agents.deleteHistoryWithWorkspace.orcaConfirmDescription',
        "Orca will delete its chats from workspaces that no longer exist, including ones deleted before today. Chats from workspaces you still have are kept. Deleted chats can't be recovered."
      )}
    />
  )
}

function DeleteCliHistorySwitch(props: HistorySettingProps): React.JSX.Element | null {
  const { hostScope, settings } = props
  const t = useTranslate()
  const search = getDeleteAgentHistorySearchEntry()
  const updateSettingsOrThrow = useAppStore((state) => state.updateSettingsOrThrow)
  const hostLabel = useSettingsHostLabel(hostScope.target)
  const query = useAppStateValue((state) => state.settingsSearchQuery)
  const environmentId =
    hostScope.target.kind === 'environment' ? hostScope.target.environmentId : null
  const hostSupportsBackfillRpc = useRuntimeHostStatusSelector(
    environmentId,
    (entry) =>
      entry?.status?.capabilities?.includes(
        WORKSPACE_CLEANUP_AGENT_TRANSCRIPT_BACKFILL_CAPABILITY
      ) === true
  )
  // Local host always runs this build; older remote hosts still sweep automatically on enable.
  const supportsExplicitBackfill = environmentId === null || hostSupportsBackfillRpc
  // The row stays mounted while search hides it, so the size is read only when it can be seen.
  const diskUsage = useCodexHistoryDiskUsage(hostScope.target, matchesSettingsSearch(query, search))
  const updateFailedMessage = t(
    'components.settings.agents.deleteHistoryWithWorkspace.updateFailed',
    "Couldn't update the setting on {{host}}.",
    { host: hostLabel }
  )
  const { setting, update } = useHostSetting({
    owner: hostScope.target,
    settingKey: 'deleteAgentTranscriptsWithWorkspace',
    localSettings: settings,
    // The throwing variant, so a failed local save shows the toast instead of only logging.
    updateLocalSettings: updateSettingsOrThrow,
    updateFailedMessage
  })
  const [confirmingLegacy, setConfirmingLegacy] = useState(false)
  const [backfillPrompt, setBackfillPrompt] = useState<{
    source: DeleteAgentHistoryBackfillSource
    usage: DeleteAgentHistoryBackfillUsage | null
  } | null>(null)

  useEffect(() => {
    if (environmentId !== null) {
      return
    }
    const openFromToast = (request: DeleteAgentHistoryBackfillRequest): void => {
      clearDeleteAgentHistoryTurnOn()
      setBackfillPrompt({ source: 'toast', usage: request.usage ?? null })
    }
    const pending = getPendingDeleteAgentHistoryTurnOn()
    if (pending) {
      openFromToast(pending)
    }
    return subscribeDeleteAgentHistoryTurnOn(openFromToast)
  }, [environmentId])

  if (setting.state === 'unsupported') {
    return null
  }

  const enabled = setting.state === 'ready' && setting.value
  const historySize = diskUsage && diskUsage.rollouts > 0 ? formatBytes(diskUsage.bytes) : null
  const promptUsage =
    backfillPrompt?.usage ??
    (diskUsage && diskUsage.rollouts > 0
      ? { bytes: diskUsage.bytes, complete: diskUsage.complete }
      : null)

  const handleToggle = (): void => {
    if (enabled) {
      void update(false)
      return
    }
    if (!supportsExplicitBackfill) {
      setConfirmingLegacy(true)
      return
    }
    void update(true).then((saved) => {
      if (saved) {
        setBackfillPrompt({
          source: 'settings',
          usage:
            diskUsage && diskUsage.rollouts > 0
              ? { bytes: diskUsage.bytes, complete: diskUsage.complete }
              : null
        })
      }
    })
  }

  const handleConfirmDeleteOldHistory = (): void => {
    const target = runtimeTargetForOwnerEnvironment(environmentId)
    void callRuntimeRpc(target, 'workspaceCleanup.backfillAgentTranscripts', undefined).catch(
      (error: unknown) => {
        toast.error(updateFailedMessage, { description: errorMessage(error) })
      }
    )
  }

  return (
    <>
      <SearchableSetting {...search}>
        <SettingsSwitchRow
          label={
            <SettingsTitleWithBadge
              title={<span className="inline-block align-middle">{search.title}</span>}
            >
              {historySize && diskUsage ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    {/* Focusable so keyboard users reach the explanation too. */}
                    <span
                      tabIndex={0}
                      className="ml-2 inline-flex rounded-full align-middle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <SettingsBadge tone="muted" className="wrap-anywhere">
                        {diskUsage.complete
                          ? t(
                              'components.settings.agents.deleteHistoryWithWorkspace.codexHistoryBadge',
                              'Codex history: {{size}}',
                              { size: historySize }
                            )
                          : t(
                              'components.settings.agents.deleteHistoryWithWorkspace.codexHistoryBadgeAtLeast',
                              'Codex history: {{size}}+',
                              { size: historySize }
                            )}
                      </SettingsBadge>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-72">
                    {diskUsage.complete
                      ? t(
                          'components.settings.agents.deleteHistoryWithWorkspace.codexHistoryTooltip',
                          'Space Codex uses for its own chat history on {{host}}, including chats from workspaces you still have.',
                          { host: hostLabel }
                        )
                      : t(
                          'components.settings.agents.deleteHistoryWithWorkspace.codexHistoryTooltipAtLeast',
                          'Codex uses at least this much space for its own chat history on {{host}}, including chats from workspaces you still have.',
                          { host: hostLabel }
                        )}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </SettingsTitleWithBadge>
          }
          description={search.description}
          checked={enabled}
          disabled={setting.state !== 'ready' || !hostScope.available}
          onChange={handleToggle}
          ariaLabel={search.title}
        />
      </SearchableSetting>
      <DeleteAgentHistoryBackfillDialog
        open={backfillPrompt !== null}
        source={backfillPrompt?.source ?? 'settings'}
        hostLabel={hostLabel}
        usage={promptUsage}
        onClose={() => setBackfillPrompt(null)}
        onConfirmDeleteOldHistory={handleConfirmDeleteOldHistory}
      />
      <Dialog open={confirmingLegacy} onOpenChange={setConfirmingLegacy}>
        <DialogContent surface="security">
          <DialogHeader>
            <DialogTitle>
              {t(
                'components.settings.agents.deleteHistoryWithWorkspace.cliConfirmTitle',
                'Delete Claude Code and Codex history from deleted workspaces?'
              )}
            </DialogTitle>
            <DialogDescription>
              {t(
                'components.settings.agents.deleteHistoryWithWorkspace.cliConfirmDescription',
                "Orca will delete Claude Code and Codex chats from workspaces that no longer exist, including ones deleted before today. Chats from workspaces you still have are kept. Deleted chats can't be recovered."
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmingLegacy(false)}>
              {t('components.settings.agents.deleteHistoryWithWorkspace.cancel', 'Cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmingLegacy(false)
                void update(true)
              }}
            >
              {t('components.settings.agents.deleteHistoryWithWorkspace.turnOn', 'Turn on')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** The single switch hosts before the split read: Orca, Claude Code and Codex history together. */
function LegacyCombinedHistorySwitch(props: HistorySettingProps): React.JSX.Element {
  const t = useTranslate()
  const search = getDeleteOrcaChatsSearchEntry()
  return (
    <HistoryDeletionSwitch
      {...props}
      settingKey="deleteChatHistoryWithWorkspace"
      search={{
        ...search,
        title: t(
          'components.settings.agents.deleteHistoryWithWorkspace.legacyTitle',
          'Delete agent history when a workspace is deleted'
        ),
        description: t(
          'components.settings.agents.deleteHistoryWithWorkspace.legacyDescription',
          "Orca, Claude Code and Codex chats from deleted workspaces are removed automatically to free disk space. They can't be recovered."
        )
      }}
      confirmTitle={t(
        'components.settings.agents.deleteHistoryWithWorkspace.legacyConfirmTitle',
        'Delete agent history from deleted workspaces?'
      )}
      confirmDescription={t(
        'components.settings.agents.deleteHistoryWithWorkspace.legacyConfirmDescription',
        "Orca will delete Orca, Claude Code and Codex chats from workspaces that no longer exist, including ones deleted before today. Chats from workspaces you still have are kept. Deleted chats can't be recovered."
      )}
    />
  )
}

function HistoryDeletionSwitch({
  hostScope,
  settings,
  settingKey,
  search,
  badge,
  detail,
  confirmTitle,
  confirmDescription,
  whenUnsupported
}: HistorySettingProps & {
  settingKey: Extract<
    HostOwnedSettingKey,
    | 'deleteOrcaChatsWithWorkspace'
    | 'deleteAgentTranscriptsWithWorkspace'
    | 'deleteChatHistoryWithWorkspace'
  >
  /** What a host that predates this switch shows instead (null hides the row); absent shows "Update Orca". */
  whenUnsupported?: React.JSX.Element | null
  search: { title: string; description: string; keywords: string[] }
  badge?: string
  detail?: React.ReactNode
  confirmTitle: string
  confirmDescription: string
}): React.JSX.Element | null {
  const t = useTranslate()
  const updateSettingsOrThrow = useAppStore((state) => state.updateSettingsOrThrow)
  const hostLabel = useSettingsHostLabel(hostScope.target)
  const { setting, update } = useHostSetting({
    owner: hostScope.target,
    settingKey,
    localSettings: settings,
    // The throwing variant, so a failed local save shows the toast instead of only logging.
    updateLocalSettings: updateSettingsOrThrow,
    updateFailedMessage: t(
      'components.settings.agents.deleteHistoryWithWorkspace.updateFailed',
      "Couldn't update the setting on {{host}}.",
      { host: hostLabel }
    )
  })
  const [confirming, setConfirming] = useState(false)
  const enabled = setting.state === 'ready' && setting.value
  if (setting.state === 'unsupported' && whenUnsupported !== undefined) {
    return whenUnsupported
  }

  return (
    <>
      <SearchableSetting {...search}>
        <SettingsSwitchRow
          label={
            <SettingsTitleWithBadge
              title={<span className="inline-block align-middle">{search.title}</span>}
              badge={badge}
            >
              {setting.state === 'unsupported' ? null : detail}
            </SettingsTitleWithBadge>
          }
          description={
            setting.state === 'unsupported'
              ? t(
                  'components.settings.agents.deleteHistoryWithWorkspace.unsupported',
                  'Update Orca on {{host}} to use this setting there.',
                  { host: hostLabel }
                )
              : search.description
          }
          checked={enabled}
          disabled={setting.state !== 'ready' || !hostScope.available}
          // Turning it on deletes history from workspaces deleted before now, so it asks first.
          onChange={() => (enabled ? void update(false) : setConfirming(true))}
          ariaLabel={search.title}
        />
      </SearchableSetting>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent surface="security">
          <DialogHeader>
            <DialogTitle>{confirmTitle}</DialogTitle>
            <DialogDescription>{confirmDescription}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t('components.settings.agents.deleteHistoryWithWorkspace.cancel', 'Cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirming(false)
                void update(true)
              }}
            >
              {t('components.settings.agents.deleteHistoryWithWorkspace.turnOn', 'Turn on')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
