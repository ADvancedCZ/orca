import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { parseWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { splitWorktreeId } from '../../../../shared/worktree/id'
import type { WorktreeMeta } from '../../../../shared/worktree/meta-types'
import type { WorkspaceCleanupRun } from '../../../../shared/workspace-cleanup/workspace-cleanup-run'
import { createCodexRolloutHistoryReferencesClient } from '../../../codex/history/cleanup/codex-rollout-history-references-client'
import { reportDeletedChatsSweep } from '../../../telemetry/deleted-chats-telemetry'
import { summarizeWorkspaceCleanupRun } from '../workspace-cleanup-run-summary'
import {
  goneFolderKey,
  goneFolderOf,
  readListedFolders,
  readWorkspaceParents
} from './deleted-workspace-folders'
import {
  sweepGoneWorkspaceFolderGroups,
  type ChatHistorySweepResult
} from './gone-workspace-folder-groups'
import {
  createHostTranscriptSweepDeps,
  deleteChatHistoryOfDeletedWorkspaces,
  deleteTranscriptTargets,
  isSweepableSession,
  listInScope,
  type ChatHistorySweepDeps,
  type ChatHistoryTarget,
  type SweptSession
} from './deleted-workspace-chat-history'

/** Identity and paths of one workspace that was just deleted, captured before its row was dropped. */
export type DeletedWorkspaceTranscriptTarget = {
  worktreeId: string
  cwds: readonly string[]
  /** When this workspace instance was created; transcripts older than this belong to an earlier occupant. */
  workspaceCreatedAt?: number
}

function belongsToWorkspaceInstance(
  session: SweptSession,
  target: DeletedWorkspaceTranscriptTarget
): boolean {
  if (
    typeof target.workspaceCreatedAt !== 'number' ||
    !Number.isFinite(target.workspaceCreatedAt)
  ) {
    return false
  }
  if (session.structuredSession && session.structuredSession.workspaceId !== target.worktreeId) {
    return false
  }
  const modifiedAt = Date.parse(session.modifiedAt)
  if (!Number.isFinite(modifiedAt) || modifiedAt < target.workspaceCreatedAt) {
    return false
  }
  if (session.createdAt != null) {
    const createdAt = Date.parse(session.createdAt)
    if (!Number.isFinite(createdAt) || createdAt < target.workspaceCreatedAt) {
      return false
    }
  }
  return true
}

/** Deletes only the transcripts belonging to one workspace that was just deleted. */
export async function sweepDeletedWorkspaceAgentTranscripts(
  deps: ChatHistorySweepDeps,
  target: DeletedWorkspaceTranscriptTarget
): Promise<ChatHistorySweepResult> {
  const empty: ChatHistorySweepResult = { deleted: 0, failed: 0, freedBytes: 0 }
  if (
    !deps.isEnabled() ||
    deps.signal?.aborted ||
    typeof target.workspaceCreatedAt !== 'number' ||
    !Number.isFinite(target.workspaceCreatedAt)
  ) {
    return empty
  }
  const listed = await readListedFolders(deps.store)
  if (!listed.complete) {
    return empty
  }
  const parents = await readWorkspaceParents(deps.store, listed)
  if (parents.ids.size === 0) {
    return empty
  }
  const targetFolderKeys = new Set<string>()
  const scopePaths = new Set<string>()
  for (const cwd of target.cwds) {
    if (!cwd || parseWslUncPath(cwd)) {
      continue
    }
    const folder = await goneFolderOf(cwd)
    if (!folder || !parents.ids.has(folder.ancestorId)) {
      continue
    }
    const key = goneFolderKey(folder)
    if (listed.claims.has(key)) {
      continue
    }
    targetFolderKeys.add(key)
    scopePaths.add(cwd)
    // Scope both spellings: agents record the physical cwd, worktree IDs hold the configured one.
    const realAncestor = await realpath(folder.ancestor).catch(() => null)
    if (realAncestor && realAncestor !== folder.ancestor) {
      scopePaths.add(join(realAncestor, folder.name))
    }
  }
  if (targetFolderKeys.size === 0) {
    return empty
  }
  const sessions = await listInScope(deps, [...scopePaths])
  const matched: { path: string; chat: ChatHistoryTarget }[] = []
  for (const session of sessions) {
    if (
      !session.cwd ||
      !isSweepableSession(session, deps.now) ||
      !belongsToWorkspaceInstance(session, target)
    ) {
      continue
    }
    const folder = await goneFolderOf(session.cwd)
    if (folder && targetFolderKeys.has(goneFolderKey(folder))) {
      matched.push({
        path: session.cwd,
        chat: { agent: session.agent, filePath: session.filePath }
      })
    }
  }
  if (matched.length === 0) {
    return empty
  }
  return sweepGoneWorkspaceFolderGroups(
    { ...deps, listed, parentIds: parents.ids },
    matched,
    (key, targets, stillGone) => deleteTranscriptTargets(deps, key, targets, stillGone)
  )
}

/** Deletes the Claude Code and Codex transcripts belonging to one workspace that was just deleted. */
export function deleteAgentTranscriptsForDeletedWorkspace(
  store: RuntimeStore,
  target: DeletedWorkspaceTranscriptTarget,
  signal?: AbortSignal
): Promise<ChatHistorySweepResult> {
  if (store.getSettings().deleteAgentTranscriptsWithWorkspace !== true) {
    return Promise.resolve({ deleted: 0, failed: 0, freedBytes: 0 })
  }
  let references: ReturnType<typeof createCodexRolloutHistoryReferencesClient> | null = null
  const getReferences = (): ReturnType<typeof createCodexRolloutHistoryReferencesClient> =>
    (references ??= createCodexRolloutHistoryReferencesClient(
      signal ?? new AbortController().signal
    ))
  return sweepDeletedWorkspaceAgentTranscripts(
    createHostTranscriptSweepDeps(
      store,
      signal,
      getReferences,
      () => store.getSettings().deleteAgentTranscriptsWithWorkspace === true
    ),
    target
  ).finally(async () => {
    if (references) {
      await references.save()
      await references.close()
    }
  })
}

// Serializes per-workspace transcript cleanups so bulk deletes share one worker at a time.
let deletedWorkspaceTranscriptQueue: Promise<void> = Promise.resolve()

/** Extracts a deleted local workspace's recorded cwds and creation time before its row is dropped. */
export function buildDeletedWorkspaceTranscriptTarget(
  worktreeId: string,
  meta: Pick<WorktreeMeta, 'priorWorktreeIds' | 'orcaCreatedAt' | 'createdAt'> | undefined,
  hostId?: ExecutionHostId
): DeletedWorkspaceTranscriptTarget | null {
  if (hostId && normalizeExecutionHostId(hostId) !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  const cwds = [worktreeId, ...(meta?.priorWorktreeIds ?? [])]
    .map((id) => splitWorktreeId(id)?.worktreePath)
    .filter((path): path is string => Boolean(path && !parseWslUncPath(path)))
  if (cwds.length === 0) {
    return null
  }
  const workspaceCreatedAt = meta?.orcaCreatedAt ?? meta?.createdAt
  return {
    worktreeId,
    cwds,
    ...(typeof workspaceCreatedAt === 'number' && Number.isFinite(workspaceCreatedAt)
      ? { workspaceCreatedAt }
      : {})
  }
}

/** Runs after a local workspace checkout is deleted; swallows failures so disk cleanup never breaks deletion. */
export function scheduleDeletedWorkspaceAgentTranscriptsDeletion(
  store: RuntimeStore,
  target: DeletedWorkspaceTranscriptTarget | null
): void {
  if (!target || store.getSettings().deleteAgentTranscriptsWithWorkspace !== true) {
    return
  }
  deletedWorkspaceTranscriptQueue = deletedWorkspaceTranscriptQueue.then(async () => {
    try {
      await deleteAgentTranscriptsForDeletedWorkspace(store, target)
    } catch (error) {
      console.warn('[workspace-cleanup] Deleted workspace transcript cleanup failed', error)
    }
  })
}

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
  if (signal.aborted || store.getSettings().deleteAgentTranscriptsWithWorkspace !== true) {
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
      transcriptsOn: settings.deleteAgentTranscriptsWithWorkspace === true,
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
