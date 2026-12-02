// Zero-dependency cross-process lock for scripts that run without the root install (Cloud-only
// checkouts have no proper-lockfile). Same protocol as proper-lockfile: an atomic mkdir whose mtime
// the holder refreshes, so a lock taken here also excludes proper-lockfile holders of the same path.
// Why no file inside the directory: proper-lockfile removes a stale lock with rmdir.
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'

const DEFAULT_STALE_MS = 30_000
const MAX_POLL_MS = 1_000

function ownerPath(lockPath) {
  return `${lockPath}.owner`
}

function readOwner(lockPath) {
  try {
    return JSON.parse(readFileSync(ownerPath(lockPath), 'utf8'))
  } catch {
    return null
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function sameDirectory(a, b) {
  return a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
}

// Stale: not refreshed within staleMs, or recorded for this exact directory by a dead local process.
function isStale(lockPath, stat, staleMs) {
  if (stat.mtimeMs < Date.now() - staleMs) {
    return true
  }
  const owner = readOwner(lockPath)
  return (
    owner?.host === hostname() &&
    sameDirectory(owner, stat) &&
    Number.isInteger(owner.pid) &&
    !isAlive(owner.pid)
  )
}

function removeIfUnchanged(lockPath, judged) {
  try {
    // Narrows the window in which a lock acquired after the stale verdict could be removed.
    if (!sameDirectory(statSync(lockPath), judged)) {
      return
    }
    rmSync(ownerPath(lockPath), { force: true })
    rmdirSync(lockPath)
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
  }
}

/**
 * Waits for the lock at `lockPath`, then returns `{ assertHeld, release }`. Holders must keep the
 * event loop free (async child processes): the refresh timer is what keeps the lock from going stale.
 */
export async function acquireDirectoryLock(
  lockPath,
  { staleMs = DEFAULT_STALE_MS, timeoutMs = Infinity, onWait = () => {} } = {}
) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const startedAt = Date.now()
  let waiting = false
  for (let delay = 25; ; delay = Math.min(delay * 2, MAX_POLL_MS)) {
    try {
      mkdirSync(lockPath)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
    }
    let stat
    try {
      stat = statSync(lockPath)
    } catch (error) {
      if (error.code === 'ENOENT') {
        continue
      }
      throw error
    }
    if (isStale(lockPath, stat, staleMs)) {
      removeIfUnchanged(lockPath, stat)
      continue
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for lock ${lockPath}`)
    }
    if (!waiting) {
      waiting = true
      onWait(readOwner(lockPath))
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delay))
  }

  const held = statSync(lockPath)
  const owner = { pid: process.pid, host: hostname(), ino: held.ino, birthtimeMs: held.birthtimeMs }
  const temporary = `${ownerPath(lockPath)}.${process.pid}`
  writeFileSync(temporary, JSON.stringify(owner))
  renameSync(temporary, ownerPath(lockPath))

  let lost = null
  const check = () => {
    if (lost) {
      throw lost
    }
    try {
      if (!sameDirectory(statSync(lockPath), held)) {
        throw new Error('replaced by another holder')
      }
    } catch (error) {
      lost = new Error(`Lost lock ${lockPath}: ${error.message}`)
      throw lost
    }
  }
  const refresh = setInterval(() => {
    try {
      check()
      const now = new Date()
      utimesSync(lockPath, now, now)
    } catch {
      // Recorded in `lost`; the holder sees it at its next assertHeld.
    }
  }, staleMs / 2)
  refresh.unref()

  return {
    assertHeld: check,
    release() {
      clearInterval(refresh)
      if (lost) {
        return
      }
      try {
        check()
      } catch {
        return
      }
      rmSync(ownerPath(lockPath), { force: true })
      rmdirSync(lockPath)
    }
  }
}

export async function withDirectoryLock(lockPath, task, options) {
  const lock = await acquireDirectoryLock(lockPath, options)
  try {
    return await task(lock.assertHeld)
  } finally {
    lock.release()
  }
}
