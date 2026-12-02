import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { readWorkerTerminalHostScope } from '../../../../../shared/orchestration/workers/worker-terminal-host-scope'
import { potentiallyLiveRemoteAttachmentSql } from '../federation/remote-attachment-liveness'
import type { OrchestrationDbConnection } from '../orchestration-db'
import { WORKER_DISPATCH_WORKTREE_EXPR } from './worker-created-worktrees'

export type LiveWorkerWorktree = { worktreeId: string; hostId: ExecutionHostId }

export function readLiveWorkerWorktrees(
  db: OrchestrationDbConnection,
  worktreeIds?: readonly string[]
): LiveWorkerWorktree[] {
  // Both partial indexes enumerate potentially live rows only, even in a long-lived workspace.
  const rows = db.db
    .prepare(`
    WITH active AS (
      SELECT dispatch_id, ${WORKER_DISPATCH_WORKTREE_EXPR} AS worktree_id
        FROM worker_dispatches INDEXED BY idx_worker_dispatches_recoverable
       WHERE ${potentiallyLiveRemoteAttachmentSql()}
      UNION ALL
      SELECT dispatch_id, worktree_id
        FROM remote_dispatch_attachments INDEXED BY idx_remote_dispatch_attachments_active_pane
       WHERE ${potentiallyLiveRemoteAttachmentSql()}
    )
    SELECT active.worktree_id, COALESCE(d.host_scope, t.host_scope) AS host_scope
      FROM active
      LEFT JOIN dispatch_contexts d ON d.id = active.dispatch_id
      LEFT JOIN worker_terminal_resources t ON t.owner_dispatch_id = active.dispatch_id
     WHERE ${worktreeIds ? 'active.worktree_id IN (SELECT value FROM json_each(?))' : 'active.worktree_id IS NOT NULL'}
  `)
    .all(...(worktreeIds ? [JSON.stringify(worktreeIds)] : []))
  const matching: LiveWorkerWorktree[] = []
  for (const row of rows) {
    const scope = readWorkerTerminalHostScope(
      typeof row.host_scope === 'string' ? row.host_scope : null
    )
    const workerHost: ExecutionHostId | undefined =
      scope.kind === 'local' || scope.kind === 'absent'
        ? LOCAL_EXECUTION_HOST_ID
        : scope.kind === 'remote' && scope.scope?.kind === 'ssh'
          ? `ssh:${scope.scope.targetId}`
          : undefined
    if (workerHost && typeof row.worktree_id === 'string') {
      matching.push({ worktreeId: row.worktree_id, hostId: workerHost })
    }
  }
  return matching
}
