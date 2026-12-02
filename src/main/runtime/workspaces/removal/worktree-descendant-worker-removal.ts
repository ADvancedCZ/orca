import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { readBotOrchestrationSnapshot } from '../../../workspaces/cleanup/workspace-cleanup-bot-orchestration'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import type { RemoveManagedWorktreeOptions } from '../catalog/runtime-worktree-selection'
import { savedInstanceIdReader } from '../lineage/saved-lineage-reads'

export function checkDescendantWorkers(
  runtime: { requireStore(): RuntimeStore; getExistingOrchestrationDb(): OrchestrationDb | null },
  worktreeId: string,
  hostId: ExecutionHostId | undefined,
  options: Pick<RemoveManagedWorktreeOptions, 'archive' | 'force'>
): { lineageWarning?: string } {
  if (options.archive) {
    return {}
  }
  const store = runtime.requireStore()
  const lineage = Object.values(store.getAllWorktreeLineage?.() ?? {})
  if (!lineage.some((edge) => edge.parentWorktreeId === worktreeId)) {
    return {}
  }
  const instanceIdOf = savedInstanceIdReader(store, hostId)
  const childrenByParent = new Map<string, string[]>()
  for (const edge of lineage) {
    if (
      instanceIdOf(edge.worktreeId) === edge.worktreeInstanceId &&
      instanceIdOf(edge.parentWorktreeId) === edge.parentWorktreeInstanceId
    ) {
      const children = childrenByParent.get(edge.parentWorktreeId) ?? []
      children.push(edge.worktreeId)
      childrenByParent.set(edge.parentWorktreeId, children)
    }
  }
  const descendants = new Set([worktreeId])
  for (const id of descendants) {
    for (const child of childrenByParent.get(id) ?? []) {
      descendants.add(child)
    }
  }
  descendants.delete(worktreeId)
  if (descendants.size === 0) {
    return {}
  }

  const evidence = readBotOrchestrationSnapshot({
    getOrchestrationDb: () => runtime.getExistingOrchestrationDb(),
    worktreeIds: [...descendants],
    bots: [],
    records: null,
    workerHoldHost: hostId ?? 'local'
  })
  const affected =
    evidence.status === 'ok'
      ? [...descendants].filter((id) => evidence.byWorktreeId.get(id)?.hasActiveOrRetainedWorker)
      : []
  const message =
    evidence.status === 'unverified'
      ? 'Removing this worktree will detach its children. Orca could not verify their worker state.'
      : affected.length > 0
        ? `Removing this worktree will detach its children. Active or retained workers are still in ${affected.join(', ')}.`
        : undefined
  if (message && !options.force) {
    throw new Error(`${message} Finish or stop their workers first, or pass --force to continue.`)
  }
  return message ? { lineageWarning: message } : {}
}
