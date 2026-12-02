import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { preservedBranchCleanupScopeKey } from '../../../../shared/git/branches/preserved-branch-cleanup'
import { pendingWorktreeRemovals } from '../../../workspaces/removal/worktree-removal-table'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import { OrchestrationError } from '../../orchestration/orchestration-error'
import { savedInstanceIdReader } from '../lineage/saved-lineage-reads'
import type { RuntimeWorktreeRemovalInFlight } from './runtime-worktree-removal-in-flight'

export function assertNoAncestorWorktreeRemoval(
  store: RuntimeStore,
  removals: RuntimeWorktreeRemovalInFlight,
  worktreeId: string,
  hostId: ExecutionHostId
): void {
  if (removals.size === 0 && pendingWorktreeRemovals.size === 0) {
    return
  }
  let link = store.getWorktreeLineage?.(worktreeId)
  if (!link) {
    return
  }
  const instanceIdOf = savedInstanceIdReader(store, hostId)
  const seen = new Set([worktreeId])
  while (link && !seen.has(link.parentWorktreeId)) {
    const parentId = link.parentWorktreeId
    if (
      instanceIdOf(link.worktreeId) !== link.worktreeInstanceId ||
      instanceIdOf(parentId) !== link.parentWorktreeInstanceId
    ) {
      return
    }
    const key = preservedBranchCleanupScopeKey({ worktreeId: parentId, hostId })
    const pendingDelete =
      hostId === 'local' &&
      pendingWorktreeRemovals.has(parentId) &&
      !store.getWorktreeMeta(parentId)?.archivedCheckout
    if (removals.blocksDescendantWorkers(key) || pendingDelete) {
      throw new OrchestrationError(
        'worktree_removal_in_progress',
        `A parent worktree is being removed (${parentId}). Wait for removal to finish before starting a worker here.`
      )
    }
    seen.add(parentId)
    link = store.getWorktreeLineage?.(parentId)
  }
}
