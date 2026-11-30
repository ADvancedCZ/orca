// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../../../../../shared/orca-profiles/constants'
import { WORKSPACE_CLEANUP_AGENT_TRANSCRIPT_BACKFILL_CAPABILITY } from '../../../../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'

const mockCallRuntimeRpc = vi.fn()
const mockUpdateSettingsOrThrow = vi.fn()

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: (...args: unknown[]) => mockCallRuntimeRpc(...args)
}))

vi.mock('@/store', () => ({
  useAppStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      updateSettingsOrThrow: mockUpdateSettingsOrThrow,
      settingsSearchQuery: ''
    })
}))

vi.mock('@/store/retained-views/app-state-view', () => ({
  useAppStateValue: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      settingsSearchQuery: '',
      runtimeEnvironments: [{ id: 'env-ssh-1', name: 'Linux Box', kind: 'ssh' }]
    })
}))

vi.mock('@/store/slices/runtime-status/views/use-runtime-status-view', () => ({
  useRuntimeHostStatusSelector: (
    environmentId: string | null,
    selector: (entry: unknown) => unknown
  ) =>
    selector(
      environmentId
        ? {
            connectionState: 'connected',
            status: { capabilities: [WORKSPACE_CLEANUP_AGENT_TRANSCRIPT_BACKFILL_CAPABILITY] }
          }
        : undefined
    )
}))

vi.mock('./use-codex-history-disk-usage', () => ({
  useCodexHistoryDiskUsage: () => ({ bytes: 15_000_000_000, rollouts: 1200, complete: true })
}))

vi.mock('@/diagnostics/telemetry/telemetry', () => ({
  track: vi.fn()
}))

import { TooltipProvider } from '../../../ui/tooltip'
import { DeleteAgentHistoryWithWorkspaceSetting } from './DeleteAgentHistoryWithWorkspaceSetting'

describe('DeleteAgentHistoryWithWorkspaceSetting', () => {
  beforeEach(() => {
    mockCallRuntimeRpc.mockReset()
    mockUpdateSettingsOrThrow.mockReset()
    mockUpdateSettingsOrThrow.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('unchecks the switch when turned off on both local and SSH remote hosts', async () => {
    // 1. Local host: switch starts checked, clicking writes false.
    const localSettings = {
      ...getDefaultSettings('/Users/test'),
      deleteAgentTranscriptsWithWorkspace: true
    }
    const { rerender } = render(
      <TooltipProvider>
        <DeleteAgentHistoryWithWorkspaceSetting
          hostScope={{ target: { kind: 'local' }, available: true }}
          settings={localSettings}
        />
      </TooltipProvider>
    )
    const localSwitch = screen.getByRole('switch', {
      name: 'Delete Claude Code and Codex history when a workspace is deleted'
    })
    expect(localSwitch.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(localSwitch)
    await waitFor(() => {
      expect(mockUpdateSettingsOrThrow).toHaveBeenCalledWith({
        deleteAgentTranscriptsWithWorkspace: false
      })
    })
    rerender(
      <TooltipProvider>
        <DeleteAgentHistoryWithWorkspaceSetting
          hostScope={{ target: { kind: 'local' }, available: true }}
          settings={{ ...localSettings, deleteAgentTranscriptsWithWorkspace: false }}
        />
      </TooltipProvider>
    )
    expect(localSwitch.getAttribute('aria-checked')).toBe('false')
    cleanup()

    // 2. SSH remote host: single useHostSetting hook updates its own state to unchecked immediately.
    mockCallRuntimeRpc.mockImplementation(async (_target, method: string, params?: unknown) => {
      if (method === 'settings.get') {
        return {
          settings: {
            deleteOrcaChatsWithWorkspace: true,
            deleteAgentTranscriptsWithWorkspace: true
          }
        }
      }
      if (method === 'settings.update') {
        const updates = typeof params === 'object' && params !== null ? params : {}
        return {
          settings: {
            deleteOrcaChatsWithWorkspace: true,
            deleteAgentTranscriptsWithWorkspace: false,
            ...updates
          }
        }
      }
      return {}
    })

    render(
      <TooltipProvider>
        <DeleteAgentHistoryWithWorkspaceSetting
          hostScope={{
            target: { kind: 'environment', environmentId: 'env-ssh-1' },
            available: true
          }}
          settings={localSettings}
        />
      </TooltipProvider>
    )
    const sshSwitch = await screen.findByRole('switch', {
      name: 'Delete Claude Code and Codex history when a workspace is deleted'
    })
    await waitFor(() => {
      expect(sshSwitch.getAttribute('aria-checked')).toBe('true')
    })
    fireEvent.click(sshSwitch)
    await waitFor(() => {
      expect(sshSwitch.getAttribute('aria-checked')).toBe('false')
    })
    expect(mockCallRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'environment', environmentId: 'env-ssh-1' },
      'settings.update',
      { deleteAgentTranscriptsWithWorkspace: false },
      expect.any(Object)
    )
  })
})
