import React from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { getAgentLabel } from '@/lib/agent-catalog/agent-catalog'
import { uiDateTimeFormat } from '@/i18n/ui-intl-formatters'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { UsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import type {
  RateLimitState,
  RateLimitWindow
} from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { StatusBarUsageMode } from '../../../../../shared/status-bar/status-bar-usage-mode'
import { ProviderDetailsMenu } from './ProviderDetailsMenu'
import { ProviderRateLimitWindowSection } from './provider-usage-panel'
import { UsageDisplayToggle } from './usage-meter'
import { CompactUsageMetric, DetailMetric } from './usage-roster-metrics'
import { validResetAt } from './usage-reset-caption'

const TIMESTAMP: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' }

function validQuotaWindow(window: RateLimitWindow | null | undefined): RateLimitWindow | null {
  return window &&
    Number.isFinite(window.usedPercent) &&
    window.usedPercent >= 0 &&
    window.usedPercent <= 100
    ? window
    : null
}

export function AgentUsageReadingRow({
  agent,
  devin,
  ownerUnreachable,
  display,
  mode,
  now,
  actionsAvailable
}: {
  agent: TuiAgent
  devin: RateLimitState['devinQuota']
  ownerUnreachable: boolean
  display: UsagePercentageDisplay
  mode: StatusBarUsageMode
  now: number
  actionsAvailable: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const dates = uiDateTimeFormat(TIMESTAMP, locale)
  const name = getAgentLabel(agent)
  const dailyLabel = t('auto.components.status.bar.UsageRosterPanel.dailyLimit', 'Daily limit')
  const quota = agent === 'devin' && !ownerUnreachable ? devin : null
  const daily = validQuotaWindow(quota?.daily)
  const sections = [
    { label: dailyLabel, window: daily },
    {
      label: t('auto.components.status.bar.UsageRosterPanel.weeklyLimit', 'Weekly limit'),
      window: validQuotaWindow(quota?.weekly)
    }
  ].flatMap(({ label, window }) => (window ? [{ label, window }] : []))
  const updatedAt = validResetAt(quota?.updatedAt)
  const updated =
    updatedAt === null
      ? null
      : t('auto.components.status.bar.tooltip.updatedAgo', 'Updated {{time}}', {
          time: dates.format(updatedAt)
        })
  const hasUsage = sections.length > 0
  const row = (
    <div data-usage-mode={mode} className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex items-center gap-2.5">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-secondary">
          <AgentIcon agent={agent} size={13} />
        </span>
        <span className="truncate text-[13px] font-medium text-foreground">{name}</span>
        {hasUsage && mode === 'compact' ? (
          <span className="ml-auto">
            <CompactUsageMetric
              label={dailyLabel}
              usedPercent={daily?.usedPercent}
              display={display}
            />
          </span>
        ) : (
          <span className="min-w-0 text-2xs text-muted-foreground">
            {ownerUnreachable
              ? t(
                  'auto.components.status.bar.UsageRosterPanel.usageUnavailable',
                  'Usage unavailable'
                )
              : hasUsage
                ? updated
                : t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')}
          </span>
        )}
      </div>
      {hasUsage && mode === 'verbose' ? (
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 pl-[30px]">
          {sections.map((section) => {
            const reset = validResetAt(section.window.resetsAt)
            const resetLabel =
              reset === null
                ? section.window.resetDescription
                : t('auto.components.status.bar.UsageRosterPanel.resetDate', 'Reset {{time}}', {
                    time: dates.format(reset)
                  })
            return (
              <React.Fragment key={section.label}>
                <DetailMetric section={section} label={section.label} display={display} />
                <span className="text-2xs tabular-nums text-muted-foreground">{resetLabel}</span>
              </React.Fragment>
            )
          })}
        </div>
      ) : null}
      {!hasUsage && !ownerUnreachable && agent === 'devin' && mode === 'verbose' ? (
        <span className="pl-[30px] text-2xs text-muted-foreground">
          {t(
            'auto.components.status.bar.UsageRosterPanel.devinEmpty',
            'Refresh Usage or run /usage in a Devin terminal to check your account quota.'
          )}
        </span>
      ) : null}
    </div>
  )
  if (!hasUsage || !actionsAvailable) {
    return (
      <div role="group" aria-label={name} className="min-w-0 px-3.5 py-2.5">
        {row}
      </div>
    )
  }
  return (
    <ProviderDetailsMenu
      asSubmenu
      provider={null}
      ariaLabel={name}
      triggerContent={row}
      topContent={
        <div className="w-full space-y-3 p-2 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                <AgentIcon agent={agent} size={13} />
                {name}
              </span>
              <UsageDisplayToggle asMenuItem />
            </div>
            {updated && <div className="text-muted-foreground/80">{updated}</div>}
          </div>
          <div className="border-t border-border/70" />
          {sections.map(({ label, window }) => (
            <ProviderRateLimitWindowSection
              key={label}
              label={label}
              window={window}
              fallbackCaption={window.resetDescription}
              now={now}
              usagePercentageDisplay={display}
            />
          ))}
        </div>
      }
    />
  )
}
