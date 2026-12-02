import React from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { getAgentLabel } from '@/lib/agent-catalog/agent-catalog'
import { uiDateTimeFormat } from '@/i18n/ui-intl-formatters'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { UsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import type { RateLimitState } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { formatUsagePercentageLabel } from './usage-percentage-label'
import { DetailMetric } from './usage-roster-metrics'
import { validResetAt } from './usage-reset-caption'

const TIMESTAMP: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' }

export function AgentUsageReadingRow({
  agent,
  devin,
  ownerUnreachable,
  display
}: {
  agent: TuiAgent
  devin: RateLimitState['devinQuota']
  ownerUnreachable: boolean
  display: UsagePercentageDisplay
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const dates = uiDateTimeFormat(TIMESTAMP, locale)
  const name = getAgentLabel(agent)
  let summary: string | undefined
  let details: React.ReactNode
  if (ownerUnreachable) {
    summary = t('auto.components.status.bar.UsageRosterPanel.usageUnavailable', 'Usage unavailable')
  } else if (agent === 'devin') {
    const windows = [
      {
        label: t('auto.components.status.bar.UsageRosterPanel.dailyLimit', 'Daily limit'),
        window: devin?.daily
      },
      {
        label: t('auto.components.status.bar.UsageRosterPanel.weeklyLimit', 'Weekly limit'),
        window: devin?.weekly
      }
    ].flatMap(({ label, window }) =>
      window &&
      Number.isFinite(window.usedPercent) &&
      window.usedPercent >= 0 &&
      window.usedPercent <= 100
        ? [{ label, window }]
        : []
    )
    if (devin && windows.length > 0) {
      const updatedAt = validResetAt(devin.updatedAt)
      if (updatedAt !== null) {
        summary = t('auto.components.status.bar.tooltip.updatedAgo', 'Updated {{time}}', {
          time: dates.format(updatedAt)
        })
      }
      details = windows.map((section) => {
        const reset = validResetAt(section.window.resetsAt)
        const resetLabel =
          reset === null
            ? section.window.resetDescription
            : t('auto.components.status.bar.UsageRosterPanel.resetDate', 'Reset {{time}}', {
                time: dates.format(reset)
              })
        return (
          <div key={section.label} className="flex flex-wrap items-center gap-x-3">
            <DetailMetric
              section={section}
              label={section.label}
              display={display}
              title={formatUsagePercentageLabel(section.window.usedPercent, display, t)}
            />
            {resetLabel ? <span>{resetLabel}</span> : null}
          </div>
        )
      })
    } else {
      summary = t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')
      details = t(
        'auto.components.status.bar.UsageRosterPanel.devinEmpty',
        'Sign in to the Devin CLI, then refresh Usage to check your account quota.'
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
        {summary && <span className="min-w-0 text-2xs text-muted-foreground">{summary}</span>}
      </div>
      {details && (
        <div className="mt-1 space-y-1 pl-[30px] text-2xs text-muted-foreground">{details}</div>
      )}
    </div>
  )
}
