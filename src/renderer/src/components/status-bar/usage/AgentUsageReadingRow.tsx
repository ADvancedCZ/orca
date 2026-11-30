import React from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { getAgentLabel } from '@/lib/agent-catalog/agent-catalog'
import { uiDateTimeFormat, uiNumberFormat } from '@/i18n/ui-intl-formatters'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { UsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import type { RateLimitState } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { StatusBarUsageMode } from '../../../../../shared/status-bar/status-bar-usage-mode'
import { AntigravityUsageNoticeRow } from './AntigravityUsageNoticeRow'
import { formatUsagePercentageLabel } from './usage-percentage-label'

const TIMESTAMP: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' }
const QUANTITY: Intl.NumberFormatOptions = { maximumSignificantDigits: 8 }

export function AgentUsageReadingRow({
  agent,
  antigravity,
  devin,
  ownerUnreachable,
  mode,
  display
}: {
  agent: TuiAgent
  antigravity: RateLimitState['antigravityUsage']
  devin: RateLimitState['devinUsage']
  ownerUnreachable: boolean
  mode: StatusBarUsageMode
  display: UsagePercentageDisplay
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const dates = uiDateTimeFormat(TIMESTAMP, locale)
  const quantities = uiNumberFormat(QUANTITY, locale)
  const name = getAgentLabel(agent)
  let summary: string
  let details: React.ReactNode
  if (ownerUnreachable) {
    summary = t('auto.components.status.bar.UsageRosterPanel.usageUnavailable', 'Usage unavailable')
  } else if (agent === 'antigravity') {
    if (!antigravity) {
      return <AntigravityUsageNoticeRow mode={mode} />
    }
    summary = t(
      'auto.components.status.bar.UsageRosterPanel.antigravitySource',
      '{{account}} · CLI reading {{time}}',
      {
        account: antigravity.email,
        time: dates.format(antigravity.updatedAt)
      }
    )
    details = antigravity.buckets.map((bucket) => {
      const values: string[] = []
      if (bucket.remainingFraction !== null) {
        values.push(formatUsagePercentageLabel((1 - bucket.remainingFraction) * 100, display, t))
      }
      if (bucket.remainingAmount !== null) {
        values.push(
          t('auto.components.status.bar.UsageRosterPanel.amountRemaining', '{{amount}} remaining', {
            amount: quantities.format(bucket.remainingAmount)
          })
        )
      }
      if (bucket.resetsAt !== null) {
        values.push(
          t('auto.components.status.bar.UsageRosterPanel.resetDate', 'Reset {{time}}', {
            time: dates.format(bucket.resetsAt)
          })
        )
      }
      return (
        <div key={bucket.name} className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium text-foreground">{bucket.name}</span>
          {values.join(' · ')}
        </div>
      )
    })
  } else if (agent === 'devin') {
    if (devin) {
      const costs: string[] = []
      if (devin.credits !== null) {
        costs.push(
          t('auto.components.status.bar.UsageRosterPanel.devinCredits', '{{amount}} credits', {
            amount: quantities.format(devin.credits)
          })
        )
      }
      if (devin.acus !== null) {
        costs.push(
          t('auto.components.status.bar.UsageRosterPanel.devinAcus', '{{amount}} ACUs', {
            amount: quantities.format(devin.acus)
          })
        )
      }
      summary = costs.join(' · ')
      details = t(
        'auto.components.status.bar.UsageRosterPanel.devinSessions',
        'Metered sessions on this host: {{sessions}} · Updated {{time}}',
        {
          sessions: quantities.format(devin.sessionCount),
          time: dates.format(devin.updatedAt)
        }
      )
    } else {
      summary = t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')
      details = t(
        'auto.components.status.bar.UsageRosterPanel.devinEmpty',
        'No session usage reading from this host. Open /usage in Devin to view account usage.'
      )
    }
  } else {
    summary = t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')
  }
  return (
    <div
      role="group"
      aria-label={name}
      className="min-w-0 whitespace-normal break-words px-3.5 py-2.5 text-[13px]"
    >
      <div className="flex items-center gap-2.5">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-secondary">
          <AgentIcon agent={agent} size={13} />
        </span>
        <span className="font-medium">{name}</span>
        <span className="min-w-0 text-2xs text-muted-foreground">{summary}</span>
      </div>
      {details && (
        <div className="mt-1 space-y-1 pl-[30px] text-2xs text-muted-foreground">{details}</div>
      )}
    </div>
  )
}
