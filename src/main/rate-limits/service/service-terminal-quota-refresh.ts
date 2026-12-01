import type { RateLimitState } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { RateLimitService } from './rate-limit-service'

export async function refreshTerminalQuotas(
  service: Pick<RateLimitService, 'setAntigravityUsage' | 'setDevinQuota'>,
  disabled: NonNullable<RateLimitState['disabledTuiAgents']>,
  signal: AbortSignal
): Promise<void> {
  const antigravity = async (): Promise<void> => {
    if (disabled.includes('antigravity')) {
      return
    }
    const { fetchAntigravityQuota } =
      await import('../providers/antigravity/antigravity-quota-fetcher')
    const reading = await fetchAntigravityQuota(signal)
    if (reading && !signal.aborted) {
      service.setAntigravityUsage(reading, true)
    }
  }
  const devin = async (): Promise<void> => {
    if (disabled.includes('devin')) {
      return
    }
    const { fetchDevinQuota } = await import('../providers/devin/devin-quota-fetcher')
    const reading = await fetchDevinQuota(signal)
    if (reading && !signal.aborted) {
      service.setDevinQuota(reading)
    }
  }
  await Promise.allSettled([antigravity(), devin()])
}
