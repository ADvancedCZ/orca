import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { dispatch } from '../../../src/cli/dispatch/dispatch'
import { RuntimeClient } from '../../../src/cli/runtime/client'
import { RuntimeClientError } from '../../../src/cli/runtime/connection/types'
import { removeTree } from '../../../src/shared/file-write/windows-transient-lock-removal'
import { hostWorktreeTarget } from '../../../src/shared/worktree/host-qualified-identity'
import { composeWorktreeId } from '../../../src/shared/worktree/id'
import {
  folderWorkspaceKey,
  worktreeWorkspaceKey
} from '../../../src/shared/workspace/identity/workspace-scope'
import {
  closeTestStores,
  createStore,
  makeRepo,
  testState
} from '../../../src/main/persistence/persistence-test-harness'
import { LocalPtyProvider } from '../../../src/main/providers/local-pty/local-pty-provider'
import { installRealWorkerThreadChildProcesses } from '../../../src/main/worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { loadWorktreeRemovalRecordsForStore } from '../../../src/main/workspaces/removal/worktree-removal-records-load'
import { closeWorktreeRemovalRecords } from '../../../src/main/workspaces/removal/worktree-removal-table'
import { OrcaRuntimeService } from '../../../src/main/runtime/orca-runtime'
import { OrchestrationDb } from '../../../src/main/runtime/orchestration/db/orchestration-db'
import { RpcDispatcher } from '../../../src/main/runtime/rpc/dispatcher'
import { WORKTREE_METHODS } from '../../../src/main/runtime/rpc/methods/workspaces/worktree'
import { FOLDER_WORKSPACE_METHODS } from '../../../src/main/runtime/rpc/methods/workspaces/folder-workspace'

installRealWorkerThreadChildProcesses()

afterEach(async () => {
  vi.restoreAllMocks()
  await closeWorktreeRemovalRecords()
  await closeTestStores()
  await removeTree(testState.dir)
})

it('refuses a live child, reports explicit detachment, and accepts a settled child', async () => {
  testState.dir = await realpath(await mkdtemp(join(tmpdir(), 'orca-child-worker-rm-')))
  const repoPath = join(testState.dir, 'repo')
  await mkdir(repoPath)
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repoPath, windowsHide: true })
  }
  git('init', '-q')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'seed'
  )
  const store = createStore()
  await loadWorktreeRemovalRecordsForStore(store)
  const repo = makeRepo({ id: 'repo', path: repoPath })
  store.addRepo(repo)
  function addWorktree(name: string, parent?: { id: string; name: string }) {
    const path = join(testState.dir, name)
    git('worktree', 'add', '-qb', name, path)
    const id = composeWorktreeId(repo.id, path)
    const target = hostWorktreeTarget({ id, hostId: 'local' })
    store.setWorktreeMeta(target, { instanceId: name })
    if (parent) {
      store.setWorktreeLineage(target, {
        worktreeId: id,
        worktreeInstanceId: name,
        parentWorktreeId: parent.id,
        parentWorktreeInstanceId: parent.name,
        origin: 'cli',
        capture: { source: 'explicit-cli-flag', confidence: 'explicit' },
        createdAt: 1
      })
    }
    return { id, path, name }
  }
  const parent = addWorktree('parent')
  const liveChild = addWorktree('live-child', parent)
  const settledParent = addWorktree('settled-parent')
  const settledChild = addWorktree('settled-child', settledParent)
  const group = store.createProjectGroup({ name: 'Folders', createdFrom: 'manual' })
  const folderPath = join(testState.dir, 'folder-parent')
  await mkdir(folderPath)
  const folder = store.createFolderWorkspace({ projectGroupId: group.id, folderPath })
  const folderChild = addWorktree('folder-child')
  const folderKey = folderWorkspaceKey(folder.id)
  const folderChildKey = worktreeWorkspaceKey(folderChild.id)
  store.setFolderParentLineage(hostWorktreeTarget({ id: folderChild.id, hostId: 'local' }), {
    childWorkspaceKey: folderChildKey,
    childInstanceId: folderChild.name,
    parentWorkspaceKey: folderKey,
    parentInstanceId: folder.id,
    origin: 'cli',
    capture: { source: 'explicit-cli-flag', confidence: 'explicit' },
    createdAt: 1
  })
  const db = new OrchestrationDb(':memory:')
  try {
    db.db
      .prepare(`INSERT INTO worker_dispatches (dispatch_id, state, worktree_id)
      VALUES ('live', 'ready', ?), ('settled', 'succeeded', ?), ('other-host', 'ready', ?), ('folder-worker', 'ready', ?)`)
      .run(liveChild.id, settledChild.id, settledChild.id, folderChild.id)
    db.db
      .prepare(`INSERT INTO worker_terminal_resources
      (id, origin_dispatch_id, owner_dispatch_id, terminal_handle, host_scope)
      VALUES ('resource', 'other-host', 'other-host', 'term_remote', ?)`)
      .run(JSON.stringify({ kind: 'ssh', targetId: 'other-host' }))
    const provider = new LocalPtyProvider()
    const runtime = new OrcaRuntimeService(store, undefined, { getLocalProvider: () => provider })
    runtime.setOrchestrationDb(db)
    const rpc = new RpcDispatcher({
      runtime,
      methods: [...WORKTREE_METHODS, ...FOLDER_WORKSPACE_METHODS]
    })
    const client = new RuntimeClient(testState.dir, undefined, null, 'test-host', 'orca')
    let legacyHost = false
    vi.spyOn(client, 'call').mockImplementation(async (method, params, options) => {
      if (method === 'status.get') {
        return {
          id: method,
          ok: true,
          result: runtime.getStatus(),
          _meta: { runtimeId: runtime.getRuntimeId() }
        }
      }
      const selection = options?.requestSelection
      const request = selection?.paramsForStatus(runtime.getStatus()) ?? params
      selection?.onDispatch?.()
      const reply = await rpc.dispatch({
        id: method,
        authToken: 'test',
        method,
        params:
          legacyHost && method === 'worktree.show' && request && typeof request === 'object'
            ? { ...request, includeLiveChildWorkers: undefined }
            : request
      })
      if (!reply.ok) {
        throw new RuntimeClientError(reply.error.code, reply.error.message, reply.error.data)
      }
      return reply
    })
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    const remove = (id: string, force = false) =>
      dispatch(['worktree', 'rm'], {
        client,
        cwd: repoPath,
        flags: new Map<string, string | boolean>([
          ['worktree', `id:${id}`],
          ['force', force]
        ]),
        json: true
      })

    await expect(remove(parent.id)).rejects.toMatchObject({
      code: 'worktree_has_live_children',
      message: expect.stringContaining(liveChild.id)
    })
    expect(existsSync(parent.path)).toBe(true)
    expect((await runtime.showManagedWorktree(`id:${liveChild.id}`)).parentWorktreeId).toBe(
      parent.id
    )

    legacyHost = true
    await expect(remove(parent.id)).rejects.toMatchObject({
      code: 'incompatible_runtime',
      message: expect.stringContaining('or use --force')
    })
    expect(existsSync(parent.path)).toBe(true)
    legacyHost = false

    await remove(parent.id, true)
    expect(JSON.parse(output.mock.lastCall?.[0])).toMatchObject({
      result: { removed: true, detachedChildWorktreeIds: [liveChild.id] }
    })
    expect(existsSync(parent.path)).toBe(false)
    expect(existsSync(liveChild.path)).toBe(true)
    expect((await runtime.showManagedWorktree(`id:${liveChild.id}`)).parentWorktreeId).toBeNull()

    await remove(settledParent.id)
    expect(existsSync(settledParent.path)).toBe(false)
    expect(existsSync(settledChild.path)).toBe(true)

    await expect(remove(folderKey)).rejects.toMatchObject({
      code: 'worktree_has_live_children',
      message: expect.stringContaining(folderChild.id)
    })
    expect(store.getWorkspaceLineage(folderChildKey)?.parentWorkspaceKey).toBe(folderKey)
    await remove(folderKey, true)
    expect(JSON.parse(output.mock.lastCall?.[0])).toMatchObject({
      result: { removed: true, detachedChildWorktreeIds: [folderChild.id] }
    })
    expect(existsSync(folderPath)).toBe(true)
    expect(store.getWorkspaceLineage(folderChildKey)).toBeUndefined()
  } finally {
    db.close()
  }
})
