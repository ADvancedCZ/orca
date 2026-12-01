/** What workspace cleanup deletes once a workspace's folder is gone. Absent means off for each. */
export type WorkspaceChatHistorySettings = {
  /** Orca's own chats; seeded on only for new profiles, so existing users keep their choice. */
  deleteOrcaChatsWithWorkspace?: boolean
  /** Legacy background-sweep switch read by older builds; omitted when per-workspace deletion is on so downgrades never sweep old history. */
  deleteAgentTranscriptsWithWorkspace?: boolean
  /** Per-workspace Claude Code and Codex transcript deletion; deletes only workspaces removed while on. */
  deleteAgentTranscriptsOnWorkspaceDelete?: boolean
  /** The older combined switch, which older builds and hosts read: kept true only while both legacy parts are on. */
  deleteChatHistoryWithWorkspace?: boolean
}

export function isDeleteAgentTranscriptsEnabled(
  settings:
    | Pick<
        WorkspaceChatHistorySettings,
        'deleteAgentTranscriptsOnWorkspaceDelete' | 'deleteAgentTranscriptsWithWorkspace'
      >
    | null
    | undefined
): boolean {
  return (
    settings?.deleteAgentTranscriptsOnWorkspaceDelete === true ||
    settings?.deleteAgentTranscriptsWithWorkspace === true
  )
}

/**
 * The writes one settings update implies: an older client's combined switch sets both parts, and
 * the combined switch always mirrors "both on", so an older build never deletes what one part keeps.
 * Turning on per-workspace deletion omits `deleteAgentTranscriptsWithWorkspace` so downgrading to an
 * older build never sweeps kept old history, while an older build's explicit `false` clears it on upgrade.
 */
export function chatHistoryDeletionUpdates(
  current: WorkspaceChatHistorySettings,
  updates: WorkspaceChatHistorySettings
): WorkspaceChatHistorySettings {
  const names = (key: keyof WorkspaceChatHistorySettings): boolean => key in updates
  if (
    !names('deleteChatHistoryWithWorkspace') &&
    !names('deleteOrcaChatsWithWorkspace') &&
    !names('deleteAgentTranscriptsWithWorkspace') &&
    !names('deleteAgentTranscriptsOnWorkspaceDelete')
  ) {
    return {}
  }
  if (
    names('deleteAgentTranscriptsOnWorkspaceDelete') &&
    !names('deleteChatHistoryWithWorkspace') &&
    !names('deleteAgentTranscriptsWithWorkspace')
  ) {
    const orca =
      (updates.deleteOrcaChatsWithWorkspace ?? current.deleteOrcaChatsWithWorkspace) === true
    const onDelete = updates.deleteAgentTranscriptsOnWorkspaceDelete === true
    return {
      deleteOrcaChatsWithWorkspace: orca,
      deleteAgentTranscriptsOnWorkspaceDelete: onDelete,
      // Absent when enabled so an older build neither sweeps old history nor writes `false` unless toggled off.
      deleteAgentTranscriptsWithWorkspace: onDelete ? undefined : false,
      deleteChatHistoryWithWorkspace: false
    }
  }
  const mirrored =
    names('deleteOrcaChatsWithWorkspace') &&
    names('deleteAgentTranscriptsWithWorkspace') &&
    (updates.deleteChatHistoryWithWorkspace === true) ===
      (updates.deleteOrcaChatsWithWorkspace === true &&
        updates.deleteAgentTranscriptsWithWorkspace === true)
  // Otherwise a combined value is an older client's toggle, even beside parts it echoed back stale.
  const legacy = names('deleteChatHistoryWithWorkspace') && !mirrored
  const both = legacy ? updates.deleteChatHistoryWithWorkspace === true : undefined
  const orca =
    both ?? (updates.deleteOrcaChatsWithWorkspace ?? current.deleteOrcaChatsWithWorkspace) === true
  const legacyTranscripts =
    both ??
    (updates.deleteAgentTranscriptsWithWorkspace ?? current.deleteAgentTranscriptsWithWorkspace) ===
      true
  const keepPerWorkspaceOnly =
    both === undefined &&
    !names('deleteAgentTranscriptsWithWorkspace') &&
    current.deleteAgentTranscriptsOnWorkspaceDelete === true &&
    current.deleteAgentTranscriptsWithWorkspace !== true
  if (keepPerWorkspaceOnly) {
    return {
      deleteOrcaChatsWithWorkspace: orca,
      deleteAgentTranscriptsOnWorkspaceDelete: true,
      deleteAgentTranscriptsWithWorkspace: undefined,
      deleteChatHistoryWithWorkspace: false
    }
  }
  return {
    deleteOrcaChatsWithWorkspace: orca,
    deleteAgentTranscriptsWithWorkspace: legacyTranscripts,
    ...(current.deleteAgentTranscriptsOnWorkspaceDelete !== undefined ||
    names('deleteAgentTranscriptsOnWorkspaceDelete')
      ? { deleteAgentTranscriptsOnWorkspaceDelete: legacyTranscripts }
      : {}),
    deleteChatHistoryWithWorkspace: orca && legacyTranscripts
  }
}
