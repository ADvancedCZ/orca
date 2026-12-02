import { defineMethod, type RpcContext } from '../../core'
import { WorktreeShow } from '../../../../../shared/rpc-contract/workspaces/worktree-params'
import {
  folderIdOfSelector,
  workspaceKeyOfRow
} from '../../../../../shared/workspace/identity/workspace-scope'
import type { RuntimeWorktreeRecord } from '../../../../../shared/worktree/catalog/runtime-worktree-contracts'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'

async function liveChildWorktreeIds(
  { runtime, signal }: RpcContext,
  parent: Pick<RuntimeWorktreeRecord, 'id' | 'hostId' | 'childWorktreeIds'>
): Promise<string[]> {
  if (folderIdOfSelector(parent.id)) {
    const store = runtime.requireStore()
    const workers = await runtime.readLiveWorkerWorktrees(undefined, signal)
    const children = new Set<string>()
    for (const { worktreeId, hostId } of workers) {
      const link = store.getWorkspaceLineage?.(workspaceKeyOfRow(worktreeId))
      if (link?.parentWorkspaceKey === parent.id) {
        const child = store.getWorktreeMeta(worktreeId)
        if (
          link.childInstanceId === child?.instanceId &&
          (child?.hostId ?? LOCAL_EXECUTION_HOST_ID) === hostId
        ) {
          children.add(worktreeId)
        }
      }
    }
    return [...children]
  }
  if (parent.childWorktreeIds.length === 0) {
    return []
  }
  const workers = await runtime.readLiveWorkerWorktrees(parent.childWorktreeIds, signal)
  const activeOnHost = new Set(
    workers.filter(({ hostId }) => hostId === parent.hostId).map(({ worktreeId }) => worktreeId)
  )
  return parent.childWorktreeIds.filter((id) => activeOnHost.has(id))
}

export const WORKTREE_SHOW_METHOD = defineMethod({
  name: 'worktree.show',
  permission: 'workspace',
  params: WorktreeShow,
  handler: async (params, context) => {
    const { runtime } = context
    const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
      matchFolders: params.matchFolderWorkspaces === true
    })
    return {
      worktree,
      ...(params.includeLiveChildWorkers
        ? { liveChildWorktreeIds: await liveChildWorktreeIds(context, worktree) }
        : {}),
      ...(runtime.readBotWorkspacePlace(worktree.id, worktree.hostId) !== null
        ? { botOwned: true as const }
        : {})
    }
  }
})
