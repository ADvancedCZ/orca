import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'
import { hostWorktreeTarget } from '../../../../shared/worktree/host-qualified-identity'
import { composeWorktreeId } from '../../../../shared/worktree/id'
import {
  closeTestStores,
  createStore,
  makeRepo,
  testState
} from '../../../persistence/persistence-test-harness'
import { LocalPtyProvider } from '../../../providers/local-pty/local-pty-provider'
import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { loadWorktreeRemovalRecordsForStore } from '../../../workspaces/removal/worktree-removal-records-load'
import { closeWorktreeRemovalRecords } from '../../../workspaces/removal/worktree-removal-table'
import { OrcaRuntimeService } from '../../orca-runtime'
import { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { RpcDispatcher } from '../../rpc/dispatcher'
import { WORKTREE_METHODS } from '../../rpc/methods/workspaces/worktree'

installRealWorkerThreadChildProcesses()

afterEach(async () => {
  await closeWorktreeRemovalRecords()
  await closeTestStores()
  await removeTree(testState.dir)
})

it('protects a parent from deletion while a descendant has an unsettled worker', async () => {
  testState.dir = await realpath(await mkdtemp(join(tmpdir(), 'orca-descendant-worker-')))
  const repoPath = join(testState.dir, 'repo')
  await mkdir(repoPath)
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repoPath })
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
  const worktrees = ['parent', 'child', 'grandchild'].map((name) => {
    const path = join(testState.dir, name)
    git('worktree', 'add', '-qb', name, path)
    const id = composeWorktreeId(repo.id, path)
    const target = hostWorktreeTarget({ id, hostId: 'local' })
    store.setWorktreeMeta(target, { instanceId: name })
    return { id, path, name, target }
  })
  const [parent, child, grandchild] = worktrees
  for (const [ancestor, descendant] of [
    [parent, child],
    [child, grandchild]
  ]) {
    store.setWorktreeLineage(descendant.target, {
      worktreeId: descendant.id,
      worktreeInstanceId: descendant.name,
      parentWorktreeId: ancestor.id,
      parentWorktreeInstanceId: ancestor.name,
      origin: 'cli',
      capture: { source: 'explicit-cli-flag', confidence: 'explicit' },
      createdAt: 1
    })
  }
  const db = new OrchestrationDb(':memory:')
  try {
    db.db.prepare(`INSERT INTO runs (id, objective) VALUES ('run-1', 'work')`).run()
    db.db
      .prepare(`INSERT INTO dispatch_contexts (id, run_id, task_id, status)
                  VALUES ('worker-1', 'run-1', 'task-1', 'pending')`)
      .run()
    db.db
      .prepare(`INSERT INTO worker_dispatches (dispatch_id, state, worktree_id)
                  VALUES ('worker-1', 'starting', ?)`)
      .run(grandchild.id)
    db.db
      .prepare(`INSERT INTO worker_terminal_resources (
          id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, host_scope
        ) VALUES ('remote-terminal', 'remote-worker', 'remote-worker', ?, 'term_remote', ?)`)
      .run(child.id, JSON.stringify({ kind: 'ssh', targetId: 'other-host' }))
    const provider = new LocalPtyProvider()
    const runtime = new OrcaRuntimeService(store, undefined, { getLocalProvider: () => provider })
    runtime.setOrchestrationDb(db)
    const rpc = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })
    const remove = (force: boolean) =>
      rpc.dispatch({
        id: 'remove',
        authToken: 'local',
        method: 'worktree.rm',
        params: {
          worktree: `id:${parent.id}`,
          hostId: 'local',
          force,
          waitForBackgroundRemoval: true
        }
      })

    const refused = await remove(false)
    expect(refused).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(grandchild.id) }
    })
    expect(refused.ok || refused.error.message.includes(child.id)).toBe(false)
    expect(existsSync(parent.path)).toBe(true)
    expect((await runtime.showManagedWorktree(`id:${child.id}`)).parentWorktreeId).toBe(parent.id)

    const duringRemoval = Promise.withResolvers<void>()
    const resumeRemoval = Promise.withResolvers<void>()
    const acquireWatcher = runtime.acquireFileWatcherRemoval.bind(runtime)
    vi.spyOn(runtime, 'acquireFileWatcherRemoval').mockImplementation(async (path) => {
      duringRemoval.resolve()
      await resumeRemoval.promise
      return acquireWatcher(path)
    })
    const removing = remove(true)
    try {
      await Promise.race([
        duringRemoval.promise,
        removing.then((result) => {
          throw new Error(
            result.ok ? 'Removal settled before acquiring its watcher gate' : result.error.message
          )
        })
      ])
      expect(() => runtime.assertNoAncestorWorktreeRemoval(grandchild.id)).toThrow(
        'A parent worktree is being removed'
      )
    } finally {
      resumeRemoval.resolve()
      await removing
    }
    const forced = await removing
    expect(forced, forced.ok ? undefined : forced.error.message).toMatchObject({
      ok: true,
      result: { removed: true, lineageWarning: expect.stringContaining(grandchild.id) }
    })
    expect(existsSync(parent.path)).toBe(false)
    expect(existsSync(grandchild.path)).toBe(true)
  } finally {
    db.close()
  }
})
