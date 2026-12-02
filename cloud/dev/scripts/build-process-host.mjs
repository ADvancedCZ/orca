// Builds @orca/process-host's dist for Cloud's relay pretest and typecheck.
// Every path is a single writer: gates and builds in this checkout (and concurrent Cloud pretests)
// read and publish the same dist, so each build holds the dist lock across compile and publication.
// With the root install, the root builder takes it via proper-lockfile; without all of it (a
// Cloud-only or partial install), this script takes the same lock with a zero-dependency helper.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { withDirectoryLock } from '../../../config/scripts/workspace-package-build/cross-process-directory-lock.mjs'
import {
  DIST_LOCK_PATH,
  DIST_LOCK_STALE_MS,
  stagingDirectory,
  syncCompiledOutput
} from '../../../config/scripts/workspace-package-build/dist-publication.mjs'

const defaultCloudDir = resolve(import.meta.dirname, '../..')
const ROOT_BUILDER = 'config/scripts/workspace-package-build/build-workspace-packages.mjs'
const PACKAGE_BUILDER = 'scripts/build-dist.mjs'
// What the root builder needs from process-host's own install (see its build-dist.mjs).
const ROOT_BUILD_PACKAGES = ['proper-lockfile', 'tsx/package.json', 'typescript/package.json']

function resolvesFrom(directory, specifier) {
  try {
    createRequire(join(directory, 'package.json')).resolve(specifier)
    return true
  } catch {
    return false
  }
}

function processHostDirOf(repoRoot) {
  return join(repoRoot, 'src/packages/process-host')
}

/** The root builder's command when its whole toolchain is present; otherwise null (fallback). */
export function rootBuildCommand(repoRoot) {
  const processHostDir = processHostDirOf(repoRoot)
  const complete =
    existsSync(join(repoRoot, ROOT_BUILDER)) &&
    existsSync(join(processHostDir, PACKAGE_BUILDER)) &&
    ROOT_BUILD_PACKAGES.every((specifier) => resolvesFrom(processHostDir, specifier))
  return complete ? { args: [join(repoRoot, ROOT_BUILDER)], cwd: repoRoot } : null
}

export function cloudCompilerArgs(cloudDir, processHostDir) {
  const manifestPath = createRequire(join(cloudDir, 'package.json')).resolve(
    'typescript/package.json'
  )
  const { bin } = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return [
    join(dirname(manifestPath), typeof bin === 'string' ? bin : bin.tsc),
    '-p',
    join(processHostDir, 'tsconfig.json'),
    '--typeRoots',
    join(cloudDir, 'node_modules/@types')
  ]
}

// Async so the lock's refresh timer keeps running while the child works.
function runNode(args, cwd) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true })
    child.once('error', rejectRun)
    child.once('close', (code, signal) => resolveRun(code ?? (signal ? 1 : 0)))
  })
}

/** Compiles into staging and publishes into dist, all under the dist lock the root builder uses. */
export async function buildUnderDistLock(processHostDir, compilerArgs) {
  return withDirectoryLock(
    join(processHostDir, DIST_LOCK_PATH),
    async (assertHeld) => {
      const stagingDir = stagingDirectory(processHostDir)
      try {
        const code = await runNode([...compilerArgs, '--outDir', stagingDir], processHostDir)
        if (code !== 0) {
          return code
        }
        await syncCompiledOutput(stagingDir, join(processHostDir, 'dist'), assertHeld)
        assertHeld()
        return 0
      } finally {
        rmSync(stagingDir, { recursive: true, force: true })
      }
    },
    {
      staleMs: DIST_LOCK_STALE_MS,
      onWait: (owner) =>
        console.log(`Waiting for the process-host dist lock${owner ? ` (pid ${owner.pid})` : ''}…`)
    }
  )
}

export async function buildProcessHost({
  cloudDir = defaultCloudDir,
  compilerArgs = cloudCompilerArgs
} = {}) {
  const repoRoot = dirname(cloudDir)
  const root = rootBuildCommand(repoRoot)
  if (root) {
    return runNode(root.args, root.cwd)
  }
  const processHostDir = processHostDirOf(repoRoot)
  return buildUnderDistLock(processHostDir, compilerArgs(cloudDir, processHostDir))
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  process.exitCode = await buildProcessHost()
}
