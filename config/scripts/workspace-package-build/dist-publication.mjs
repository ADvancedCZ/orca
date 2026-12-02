// Dist publication shared by every process-host dist writer: the root builder (build-dist.mjs, under
// proper-lockfile) and Cloud's fallback (cloud/dev/scripts/build-process-host.mjs, under a zero-dep
// lock with the same protocol). Zero-dependency so the fallback can run without the root install.
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync
} from 'node:fs'
import { dirname, join, relative } from 'node:path'

const STAGING_PREFIX = '.dist-staging-'
// Both writers lock this path with the same staleness, so either kind of holder excludes the other.
export const DIST_LOCK_PATH = '.dist-build.lock'
export const DIST_LOCK_STALE_MS = 30_000
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function listFiles(directory, base = directory) {
  if (!existsSync(directory)) {
    return []
  }
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? listFiles(path, base) : [relative(base, path)]
  })
}

function removeEmptyDirectories(directory, root) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirectories(join(directory, entry.name), root)
    }
  }
  if (directory !== root && readdirSync(directory).length === 0) {
    rmdirSync(directory)
  }
}

async function renameReplacing(source, target, assertLockHeld) {
  // Windows reports a transient sharing violation while a scanner or loader has the target open.
  for (let attempt = 0; ; attempt += 1) {
    // Rechecked per attempt because the retry delay lets the lock be lost.
    assertLockHeld()
    try {
      renameSync(source, target)
      return
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !RETRYABLE_RENAME_CODES.has(error.code) ||
        attempt >= 20
      ) {
        throw error
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
    }
  }
}

/** Publishes staged files into dist one atomic rename at a time, checking the lock before each. */
export async function syncCompiledOutput(stagingDir, distDir, assertLockHeld) {
  assertLockHeld()
  const staged = listFiles(stagingDir)
  const stagedSet = new Set(staged)
  const result = { written: 0, removed: 0, unchanged: 0 }
  mkdirSync(distDir, { recursive: true })
  const existing = new Set(listFiles(distDir))
  // New dependencies must exist before any replacement can import them.
  const publicationOrder = [
    ...staged.filter((file) => !existing.has(file)),
    ...staged.filter((file) => existing.has(file))
  ]
  for (const file of publicationOrder) {
    const source = join(stagingDir, file)
    const target = join(distDir, file)
    if (existsSync(target) && readFileSync(source).equals(readFileSync(target))) {
      result.unchanged += 1
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    await renameReplacing(source, target, assertLockHeld)
    result.written += 1
  }
  // Remove obsolete outputs so renamed or deleted modules cannot remain importable.
  for (const file of existing) {
    if (!stagedSet.has(file)) {
      assertLockHeld()
      rmSync(join(distDir, file), { force: true })
      result.removed += 1
    }
  }
  assertLockHeld()
  removeEmptyDirectories(distDir, distDir)
  return result
}

/** Lock holders only: removes staging left by a killed build and names a fresh one. */
export function stagingDirectory(packageDir) {
  for (const name of readdirSync(packageDir)) {
    if (name.startsWith(STAGING_PREFIX)) {
      rmSync(join(packageDir, name), { recursive: true, force: true })
    }
  }
  // Same depth as dist so emitted source-map paths are identical once moved.
  return join(packageDir, `${STAGING_PREFIX}${randomUUID().slice(0, 8)}`)
}
