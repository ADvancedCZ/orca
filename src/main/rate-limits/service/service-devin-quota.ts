import type {
  DevinQuotaReading,
  RateLimitState
} from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { RateLimitServiceTargetUsageRead } from './service-target-usage-read'

export abstract class RateLimitServiceDevinQuota extends RateLimitServiceTargetUsageRead {
  private disabledTuiAgents: RateLimitState['disabledTuiAgents']
  private devinQuota: DevinQuotaReading | null = null

  setDevinQuota(reading: DevinQuotaReading | null): void {
    if (reading === this.devinQuota) {
      return
    }
    if (
      reading &&
      (this.disabledTuiAgents?.includes('devin') ||
        reading.updatedAt < (this.devinQuota?.updatedAt ?? 0))
    ) {
      return
    }
    this.devinQuota = reading
    this.pushToRenderer()
  }

  setDisabledTuiAgents(agents: NonNullable<RateLimitState['disabledTuiAgents']>): void {
    this.disabledTuiAgents = agents
    if (agents.includes('devin')) {
      this.devinQuota = null
    }
    this.pushToRenderer()
  }

  protected devinQuotaState() {
    return {
      disabledTuiAgents: this.disabledTuiAgents,
      devinQuota: currentDevinQuota(this.devinQuota)
    }
  }

  protected override async runFetchAllCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    const fullCycle = super.runFetchAllCycle(signal, options)
    if (!options?.force || !this.disabledTuiAgents || this.disabledTuiAgents.includes('devin')) {
      return fullCycle
    }
    await Promise.all([fullCycle, this.refreshDevinQuota(signal).catch(() => {})])
  }

  private async refreshDevinQuota(signal: AbortSignal): Promise<void> {
    const { fetchDevinQuota } = await import('../providers/devin/devin-quota-fetcher')
    const reading = await fetchDevinQuota(signal)
    if (reading && !signal.aborted) {
      this.setDevinQuota(reading)
    }
  }
}

function currentDevinQuota(reading: DevinQuotaReading | null): DevinQuotaReading | null {
  if (!reading) {
    return null
  }
  const now = Date.now()
  const current = (window: DevinQuotaReading['daily']) =>
    window?.resetsAt != null && window.resetsAt <= now ? null : window
  const daily = current(reading.daily)
  const weekly = current(reading.weekly)
  return daily || weekly ? { ...reading, daily, weekly } : null
}
