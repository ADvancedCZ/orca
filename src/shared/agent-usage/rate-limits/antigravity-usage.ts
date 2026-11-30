export const ANTIGRAVITY_STATUSLINE_PATH = '/statusline/antigravity'

export type AntigravityUsageReading = {
  email: string
  updatedAt: number
  buckets: {
    name: string
    remainingFraction: number | null
    remainingAmount: number | null
    resetsAt: number | null
  }[]
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function readAntigravityStatusLine(
  body: unknown,
  updatedAt = Date.now()
): AntigravityUsageReading | null {
  if (!record(body) || body.product !== 'antigravity' || !record(body.quota)) {
    return null
  }
  const email = typeof body.email === 'string' ? body.email.trim() : ''
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    return null
  }
  const buckets: AntigravityUsageReading['buckets'] = []
  for (const [name, bucket] of Object.entries(body.quota)) {
    if (!name.trim() || name.length > 128 || !record(bucket) || bucket.disabled === true) {
      continue
    }
    const fraction = nonnegative(bucket.remaining_fraction)
    const remainingFraction = fraction !== null && fraction <= 1 ? fraction : null
    const remainingAmount = nonnegative(bucket.remaining_amount)
    if (remainingFraction === null && remainingAmount === null) {
      continue
    }
    const absolute =
      typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : Number.NaN
    const seconds = nonnegative(bucket.reset_in_seconds)
    const relative = seconds === null ? Number.NaN : updatedAt + seconds * 1000
    const reset = Number.isFinite(absolute) ? absolute : relative
    const resetsAt = Number.isFinite(new Date(reset).getTime()) ? reset : null
    buckets.push({ name, remainingFraction, remainingAmount, resetsAt })
    if (buckets.length === 64) {
      break
    }
  }
  return buckets.length ? { email, buckets, updatedAt } : null
}
