import { z } from 'zod'
import type { DevinUsageReading } from '../../shared/agent-usage/rate-limits/devin-usage'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'

const readingSchema = lazyZodSchema(() =>
  z.object({
    sessionCount: z.number().int().positive(),
    credits: z.number().nonnegative().nullable(),
    acus: z.number().nonnegative().nullable(),
    updatedAt: z.number().nonnegative()
  })
)

/** A missing measurement is a valid worker response; null signals a malformed payload to the lane. */
export function parseDevinUsageReading(value: unknown): DevinUsageReading | undefined | null {
  if (value === undefined) {
    return undefined
  }
  const reading = readingSchema.safeParse(value)
  return reading.success ? reading.data : null
}
