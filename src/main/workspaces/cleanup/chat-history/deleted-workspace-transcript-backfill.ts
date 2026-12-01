import { randomUUID } from 'node:crypto'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import { isDeleteAgentTranscriptsEnabled } from '../../../../shared/settings/workspace-chat-history-settings'
import type { WorkspaceCleanupRun } from '../../../../shared/workspace-cleanup/workspace-cleanup-run'
import { reportDeletedChatsSweep } from '../../../telemetry/deleted-chats-telemetry'
import { summarizeWorkspaceCleanupRun } from '../workspace-cleanup-run-summary'
import type { ChatHistorySweepResult } from './gone-workspace-folder-groups'
import { deleteChatHistoryOfDeletedWorkspaces } from './deleted-workspace-chat-history'

const backfillInFlightByStore = new WeakMap<RuntimeStore, Promise<ChatHistorySweepResult>>()

/** One-shot backfill of Claude Code and Codex transcripts from already-deleted workspaces, run only on explicit consent. */
export function backfillDeletedWorkspaceAgentTranscripts(
  store: RuntimeStore,
  signal: AbortSignal,
  recordRun: (run: WorkspaceCleanupRun) => Promise<void>
): Promise<ChatHistorySweepResult> {
  const existing = backfillInFlightByStore.get(store)
  if (existing) {
    return existing
  }
  const run = runAgentTranscriptBackfill(store, signal, recordRun).finally(() => {
    if (backfillInFlightByStore.get(store) === run) {
      backfillInFlightByStore.delete(store)
    }
  })
  backfillInFlightByStore.set(store, run)
  return run
}

async function runAgentTranscriptBackfill(
  store: RuntimeStore,
  signal: AbortSignal,
  recordRun: (run: WorkspaceCleanupRun) => Promise<void>
): Promise<ChatHistorySweepResult> {
  const empty: ChatHistorySweepResult = { deleted: 0, failed: 0, freedBytes: 0 }
  if (signal.aborted || !isDeleteAgentTranscriptsEnabled(store.getSettings())) {
    return empty
  }
  const startedAt = Date.now()
  const started = performance.now()
  try {
    const settings = store.getSettings()
    const { transcripts } = await deleteChatHistoryOfDeletedWorkspaces(store, signal, {
      includeTranscripts: true,
      includeOrcaChats: false
    })
    reportDeletedChatsSweep({
      trigger: 'settings',
      orcaChatsOn: settings.deleteOrcaChatsWithWorkspace === true,
      transcriptsOn: isDeleteAgentTranscriptsEnabled(settings),
      orcaChats: empty,
      transcripts,
      elapsedMs: performance.now() - started
    })
    if (transcripts.deleted > 0) {
      await recordRun(
        summarizeWorkspaceCleanupRun({
          id: randomUUID(),
          trigger: 'settings',
          startedAt,
          finishedAt: Date.now(),
          rows: [],
          chatHistory: {
            deleted: transcripts.deleted,
            failed: transcripts.failed,
            freedBytes: transcripts.freedBytes
          }
        })
      )
    }
    return transcripts
  } catch (error) {
    console.warn('[workspace-cleanup] Agent transcript backfill failed', error)
    return empty
  }
}
