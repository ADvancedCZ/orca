import { join } from 'node:path'
import type { DevinUsageReading } from '../../../../shared/agent-usage/rate-limits/devin-usage'
import { isWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { getDevinDataDirectory } from '../../../devin/devin-data-directory'
import { readDevinSessionUsage } from '../../../foreign-sqlite-readers/foreign-sqlite-reader-spawn'

const CACHE_MS = 30_000
let cached: { dbPath: string; until: number; result: Promise<DevinUsageReading | null> } | undefined

export function fetchDevinUsage(): Promise<DevinUsageReading | null> {
  const dbPath = join(getDevinDataDirectory(), 'sessions.db')
  // Background status-bar refreshes must not start a stopped WSL distro through its share.
  if (process.platform === 'win32' && isWslUncPath(dbPath)) {
    return Promise.resolve(null)
  }
  const now = Date.now()
  if (cached?.dbPath === dbPath && cached.until > now) {
    return cached.result
  }
  const result = readDevinSessionUsage(dbPath)
  cached = { dbPath, until: now + CACHE_MS, result }
  return result
}
