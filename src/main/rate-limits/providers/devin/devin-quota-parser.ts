import type {
  DevinQuotaReading,
  RateLimitWindow
} from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { stripAnsiEscapeSequences } from '../../../../shared/terminal/protocol/escape/ansi-escape-sequences'

const QUOTA_ROW =
  /^(Daily|Weekly)\s+[\u25a0\u25a1]+\s+(\d{1,3}(?:\.\d+)?)% (used|remaining)(?:\s*\u00b7\s*(resets in [^\r\n]+))?$/i
const COMMAND = /^\u276d\s*\/usage$/

function resetTimestamp(description: string, now: number): number | null {
  const duration = /^resets in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?$/i.exec(
    description
  )
  if (!duration?.slice(1).some(Boolean)) {
    return null
  }
  const [, days, hours, minutes, seconds] = duration
  const milliseconds =
    ((Number(days || 0) * 24 + Number(hours || 0)) * 60 * 60 +
      Number(minutes || 0) * 60 +
      Number(seconds || 0)) *
    1000
  return Number.isSafeInteger(now + milliseconds) ? now + milliseconds : null
}

/** Devin's welcome banner and session statistics also show percentages; only accept its /usage table. */
export function parseDevinQuotaScreen(
  lines: readonly string[],
  now = Date.now()
): DevinQuotaReading | null {
  const rows = lines.map((line) => stripAnsiEscapeSequences(line).trim()).filter(Boolean)
  const command = rows.findLastIndex((row) => COMMAND.test(row))
  if (command === -1 || rows[command + 1] !== 'Usage') {
    return null
  }
  const reading: DevinQuotaReading = { daily: null, weekly: null, updatedAt: now }
  // This completed session-only report supersedes any previously observed account windows.
  if (rows[command + 2] === 'No usage yet in this session.') {
    return reading
  }
  for (const row of rows.slice(command + 2, command + 4)) {
    const match = QUOTA_ROW.exec(row)
    if (!match) {
      break
    }
    const [, name, amount, direction, description] = match
    const percent = Number(amount)
    const key = name.toLowerCase() === 'daily' ? 'daily' : 'weekly'
    if (percent > 100 || reading[key]) {
      return null
    }
    const window: RateLimitWindow = {
      usedPercent: direction.toLowerCase() === 'used' ? percent : 100 - percent,
      windowMinutes: key === 'daily' ? 1440 : 10080,
      resetsAt: description ? resetTimestamp(description, now) : null,
      resetDescription: description ?? null
    }
    reading[key] = window
  }
  return reading.daily || reading.weekly ? reading : null
}
