import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import {
  AI_VAULT_SCOPE_PATHS_MAX_COUNT,
  type AiVaultAgent,
  type AiVaultSession
} from '../../../../shared/ai-vault/contracts/ai-vault-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { WORKSPACE_CLEANUP_RULE_GRACE_MS } from '../../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { isDeleteAgentTranscriptsEnabled } from '../../../../shared/settings/workspace-chat-history-settings'
import { listAiVaultSessions } from '../../../ai-vault/listing/cached-session-list'
import { deleteHostAiVaultSessionsPermanently } from '../../../ai-vault/deletion/host-session-delete'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { readListedFolders, readWorkspaceParents } from './deleted-workspace-folders'
import {
  sweepGoneWorkspaceFolderGroups,
  type ChatHistorySweepResult
} from './gone-workspace-folder-groups'
import {
  forgetHostNativeChats,
  listHostNativeChats,
  nativeChatWorkspaceFolder
} from './deleted-workspace-native-chats'
import { isChatStillIdleInGoneFolder } from './transcript-last-cwd'
import { isCodexRolloutStillIdleInGoneFolder } from './codex-rollout-last-cwd'
import { parseWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { deleteCodexRolloutsPermanently } from '../../../codex/history/cleanup/codex-rollout-permanent-delete'
import { listHostCodexRolloutHomes } from '../../../codex/history/cleanup/codex-host-rollout-homes'
import { createCodexRolloutHistoryReferencesClient } from '../../../codex/history/cleanup/codex-rollout-history-references-client'

export type { ChatHistorySweepResult }

/** Each part under its own setting; a part that is off reports nothing deleted. */
export type ChatHistorySweepParts = {
  transcripts: ChatHistorySweepResult
  orcaChats: ChatHistorySweepResult
}

export type ChatHistoryTarget = Pick<AiVaultSession, 'agent' | 'filePath'>

export type SweptSession = Pick<
  AiVaultSession,
  | 'agent'
  | 'filePath'
  | 'cwd'
  | 'createdAt'
  | 'modifiedAt'
  | 'executionHostId'
  | 'structuredSession'
>

export type ChatHistorySweepDeps = {
  store: RuntimeStore
  now: number
  signal?: AbortSignal
  /** Sessions whose cwd is inside one of `scopePaths`, at most AI_VAULT_SCOPE_PATHS_MAX_COUNT of them. */
  listSessions: (scopePaths: string[], signal?: AbortSignal) => Promise<AiVaultSession[]>
  /**
   * `shouldDelete` runs right before each removal, after any earlier removal in the batch;
   * `stillGone` is its cheap part (setting, rows, folder) for a last check nearest the unlink.
   */
  deleteSessions: (
    targets: ChatHistoryTarget[],
    shouldDelete: (target: ChatHistoryTarget) => Promise<boolean>,
    stillGone: () => Promise<boolean>
  ) => Promise<ChatHistorySweepResult>
  /** Orca's own chats on this host; absent sweeps none. */
  listNativeChats?: () => readonly AgentSessionRecord[]
  /** `shouldForget` runs right before each chat's deletion. */
  forgetNativeChats?: (
    chats: AgentSessionRecord[],
    shouldForget: (chat: AgentSessionRecord) => Promise<boolean>
  ) => Promise<ChatHistorySweepResult>
  /** Claude Code and Codex transcripts; read before each deletion, as the user may turn it off mid-scan. */
  isEnabled: () => boolean
  /** Orca's own chats, under their own setting; absent means off. */
  isOrcaChatsEnabled?: () => boolean
}

/**
 * Agents whose transcripts record the cwd on every message (Claude) or turn (Codex), so a chat
 * resumed in another workspace shows it. Agents that record it once (Pi, OMP, Copilot, Cursor)
 * can't prove that and are kept.
 */
const SWEPT_AGENTS: ReadonlySet<AiVaultAgent> = new Set(['claude', 'codex'])

export function isSweepableAgentSession(session: SweptSession): boolean {
  const modifiedAt = Date.parse(session.modifiedAt)
  return (
    normalizeExecutionHostId(session.executionHostId) === LOCAL_EXECUTION_HOST_ID &&
    SWEPT_AGENTS.has(session.agent) &&
    // A WSL distro's history is its own to clean, and reading it can boot the distro.
    !parseWslUncPath(session.filePath) &&
    Number.isFinite(modifiedAt)
  )
}

export function isSweepableSession(session: SweptSession, now: number): boolean {
  // Recently written history may belong to a workspace still in use or being recreated.
  return (
    isSweepableAgentSession(session) &&
    now - Date.parse(session.modifiedAt) >= WORKSPACE_CLEANUP_RULE_GRACE_MS
  )
}

/** Scope-only listing caps its paths, so a host with many workspace directories lists in batches. */
export async function listInScope(
  deps: ChatHistorySweepDeps,
  scopePaths: string[]
): Promise<SweptSession[]> {
  // Only the fields the sweep reads: a batch's full rows (previews, titles) are let go right away.
  const sessions = new Map<string, SweptSession>()
  for (let start = 0; start < scopePaths.length; start += AI_VAULT_SCOPE_PATHS_MAX_COUNT) {
    const batch = scopePaths.slice(start, start + AI_VAULT_SCOPE_PATHS_MAX_COUNT)
    for (const {
      agent,
      filePath,
      cwd,
      createdAt,
      modifiedAt,
      executionHostId,
      structuredSession
    } of await deps.listSessions(batch, deps.signal)) {
      sessions.set(filePath, {
        agent,
        filePath,
        cwd,
        createdAt,
        modifiedAt,
        executionHostId,
        structuredSession
      })
    }
  }
  return [...sessions.values()]
}

export function deleteTranscriptTargets(
  deps: ChatHistorySweepDeps,
  key: string,
  targets: ChatHistoryTarget[],
  stillGone: () => Promise<boolean>
): Promise<ChatHistorySweepResult> {
  return deps.deleteSessions(
    targets,
    async (target) => {
      const check =
        target.agent === 'codex' ? isCodexRolloutStillIdleInGoneFolder : isChatStillIdleInGoneFolder
      return (await check(target.filePath, key, Date.now())) && (await stillGone())
    },
    stillGone
  )
}

/** Deletes Orca chats and, under their own setting, transcripts whose Orca workspace folder is gone, however the workspace was deleted. */
export async function sweepDeletedWorkspaceChatHistory(
  deps: ChatHistorySweepDeps
): Promise<ChatHistorySweepParts> {
  const result: ChatHistorySweepResult = { deleted: 0, failed: 0, freedBytes: 0 }
  const listed = await readListedFolders(deps.store)
  // A listed path whose symlinks couldn't be followed could protect any folder: prove nothing.
  if (!listed.complete) {
    return { transcripts: result, orcaChats: result }
  }
  const parents = await readWorkspaceParents(deps.store, listed)
  if (parents.ids.size === 0) {
    return { transcripts: result, orcaChats: result }
  }
  const scope = { ...deps, listed, parentIds: parents.ids }
  const sessions = deps.isEnabled() ? await listInScope(deps, parents.scopePaths) : []
  const transcripts = await sweepGoneWorkspaceFolderGroups(
    scope,
    // The recorded cwd only: cached scope aliases can describe an earlier symlink target.
    sessions.flatMap((session) =>
      session.cwd && isSweepableSession(session, deps.now)
        ? [{ path: session.cwd, chat: { agent: session.agent, filePath: session.filePath } }]
        : []
    ),
    // Reading one transcript can take a while, so each is checked right before its own removal:
    // the slow transcript reads first, then the cheap folder and row checks nearest the rm.
    (key, targets, stillGone) => deleteTranscriptTargets(deps, key, targets, stillGone)
  )
  const { listNativeChats, forgetNativeChats, isOrcaChatsEnabled } = deps
  const nativeChats =
    listNativeChats && forgetNativeChats && isOrcaChatsEnabled?.()
      ? await sweepGoneWorkspaceFolderGroups(
          { ...scope, isEnabled: isOrcaChatsEnabled },
          listNativeChats().flatMap((record) => {
            const path = nativeChatWorkspaceFolder(record, deps.now)
            return path ? [{ path, chat: record }] : []
          }),
          (_key, chats, stillGone) => forgetNativeChats(chats, stillGone)
        )
      : result
  return { transcripts, orcaChats: nativeChats }
}

export function createHostTranscriptSweepDeps(
  store: RuntimeStore,
  signal: AbortSignal | undefined,
  getReferences: () => ReturnType<typeof createCodexRolloutHistoryReferencesClient>,
  isEnabled: () => boolean
): Pick<
  ChatHistorySweepDeps,
  'store' | 'now' | 'signal' | 'listSessions' | 'deleteSessions' | 'isEnabled'
> {
  return {
    store,
    now: Date.now(),
    signal,
    listSessions: async (scopePaths, scanSignal) =>
      (
        await listAiVaultSessions(
          // Unlimited: a capped list would leave older sessions of deleted workspaces behind.
          { unlimited: true, scopePaths, scopeOnly: true },
          { signal: scanSignal }
        )
      ).sessions,
    deleteSessions: async (targets, shouldDelete, stillGone) => {
      const isCodex = (target: ChatHistoryTarget): boolean => target.agent === 'codex'
      const others = targets.filter((target) => !isCodex(target))
      const codex = targets.filter(isCodex)
      const empty: ChatHistorySweepResult = { deleted: 0, failed: 0, freedBytes: 0 }
      const swept =
        others.length > 0 ? await deleteHostAiVaultSessionsPermanently(others, shouldDelete) : empty
      // AI Vault lists one name per rollout and refuses Codex deletes: links would bring it back.
      const rollouts =
        codex.length > 0
          ? await deleteCodexRolloutsPermanently(
              codex,
              shouldDelete,
              () => listHostCodexRolloutHomes(store.getSettings()),
              getReferences(),
              stillGone
            )
          : empty
      return {
        deleted: swept.deleted + rollouts.deleted,
        failed: swept.failed + rollouts.failed,
        freedBytes: swept.freedBytes + rollouts.freedBytes
      }
    },
    isEnabled
  }
}

/** The sweep against this host's real session history: AI Vault's listing and its validated delete. */
export function deleteChatHistoryOfDeletedWorkspaces(
  store: RuntimeStore,
  signal: AbortSignal,
  options?: {
    onlyOrcaChats?: ReadonlySet<string>
    includeTranscripts?: boolean
    includeOrcaChats?: boolean
  }
): Promise<ChatHistorySweepParts> {
  const onlyOrcaChats = options?.onlyOrcaChats
  const includeTranscripts = options?.includeTranscripts === true && !onlyOrcaChats
  const includeOrcaChats = options?.includeOrcaChats !== false
  // One fork index for the whole sweep, created lazily only when Codex rollouts are actually deleted.
  let references: ReturnType<typeof createCodexRolloutHistoryReferencesClient> | null = null
  const getReferences = (): ReturnType<typeof createCodexRolloutHistoryReferencesClient> => {
    references ??= createCodexRolloutHistoryReferencesClient(signal)
    return references
  }
  return sweepDeletedWorkspaceChatHistory({
    ...createHostTranscriptSweepDeps(
      store,
      signal,
      getReferences,
      () => includeTranscripts && isDeleteAgentTranscriptsEnabled(store.getSettings())
    ),
    // A retry of chats left for later lists no transcripts and checks only those chats.
    listNativeChats: onlyOrcaChats
      ? () => listHostNativeChats().filter((chat) => onlyOrcaChats.has(chat.sessionId))
      : listHostNativeChats,
    forgetNativeChats: forgetHostNativeChats,
    isOrcaChatsEnabled: () =>
      includeOrcaChats && store.getSettings().deleteOrcaChatsWithWorkspace === true
  }).finally(async () => {
    if (references) {
      await references.save()
      await references.close()
    }
  })
}
