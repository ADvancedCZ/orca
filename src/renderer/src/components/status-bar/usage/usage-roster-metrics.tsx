import React from 'react'
import type { UsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { ProviderRateLimits } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { formatBareUsagePercentage, formatScopedUsageTitle } from './usage-percentage-label'
import { getUsageHealthTone } from './usage-health-tone'
import {
  formatLocalizedResetDuration,
  formatResetsInCaption,
  validResetAt
} from './usage-reset-caption'
import {
  getTopScopedSection,
  getUrgentScopedSection,
  getUsageHeadlineSection,
  shortUsageLabel,
  usedSections,
  type UsageSection
} from './usage-headline-sections'
import { UsageBar, UsageValue } from './usage-meter'
import { formatWindowLabel } from './rate-limit-window-localized-label'

export function CompactUsageMetric({
  label,
  usedPercent,
  display
}: {
  label: string
  usedPercent?: number
  display: UsagePercentageDisplay
}): React.JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap" title={label}>
      <span className="truncate text-2xs text-muted-foreground">{label}</span>
      {usedPercent === undefined ? (
        <span className="text-xs text-muted-foreground">—</span>
      ) : (
        <>
          <UsageBar
            usedPercent={usedPercent}
            display={display}
            className="h-[5px] w-5 shrink-0 @max-[400px]:hidden"
          />
          <UsageValue
            usedPercent={usedPercent}
            display={display}
            className="text-xs font-medium text-foreground"
          />
        </>
      )}
    </span>
  )
}

export function DetailMetric({
  section,
  label,
  display,
  title
}: {
  section: UsageSection
  label: string
  display: UsagePercentageDisplay
  title?: string
}): React.JSX.Element {
  return (
    <span
      data-usage-window={section.label}
      title={title}
      className="flex shrink-0 items-center gap-1.5"
    >
      <span className="text-3xs text-muted-foreground">{label}</span>
      <UsageBar
        usedPercent={section.window.usedPercent}
        display={display}
        className="h-[5px] w-7"
      />
      <UsageValue
        usedPercent={section.window.usedPercent}
        display={display}
        className="text-2xs text-foreground"
      />
    </span>
  )
}

function ScopedUsageFlag({
  p,
  section,
  display
}: {
  p: ProviderRateLimits
  section: UsageSection
  display: UsagePercentageDisplay
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <span
      data-usage-scoped-urgent
      title={formatScopedUsageTitle(p, section, display, t)}
      className="shrink-0 text-[11px] text-muted-foreground"
    >
      {`${section.label} ${formatBareUsagePercentage(section.window.usedPercent, display, t)}`}
    </span>
  )
}

export function RowUsageSummary({
  p,
  display,
  now
}: {
  p: ProviderRateLimits
  display: UsagePercentageDisplay
  now: number
}): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  if (p.provider === 'antigravity') {
    const fiveHours = 5 * 60
    const sessions = usedSections(p, t).filter(({ window }) => window.windowMinutes === fiveHours)
    return (
      <span className="ml-auto flex min-w-0 items-center gap-3">
        {sessions.length ? (
          sessions.map((section) => (
            <CompactUsageMetric
              key={section.label}
              label={shortUsageLabel(p, section, false, t)}
              usedPercent={section.window.usedPercent}
              display={display}
            />
          ))
        ) : (
          <CompactUsageMetric label={formatWindowLabel(fiveHours)} display={display} />
        )}
      </span>
    )
  }
  const headline = getUsageHeadlineSection(p, t)
  if (!headline) {
    // Why: a Fable/MCP-only reading is still a reading; show it where the value goes, at any level.
    const only = getTopScopedSection(p, t)
    return (
      <span className="ml-auto flex shrink-0 items-center gap-2">
        {only ? (
          <span
            data-usage-scoped-only
            title={formatScopedUsageTitle(p, only, display, t)}
            className="text-right text-[12px] font-medium tabular-nums"
          >
            <span className="text-[11px] font-normal text-muted-foreground">{only.label}</span>{' '}
            {formatBareUsagePercentage(only.window.usedPercent, display, t)}
          </span>
        ) : (
          <span data-usage-not-checked className="text-[11px] text-muted-foreground">
            {t('auto.components.status.bar.UsageRosterPanel.notChecked', 'Not checked')}
          </span>
        )}
      </span>
    )
  }
  const scoped = getUrgentScopedSection(p, t)
  // Why: a nearly spent headline needs its own reset more than a scoped flag the Detailed line repeats.
  const showScoped = scoped !== null && getUsageHealthTone(headline.window.usedPercent) !== 'urgent'
  const resetsAt = validResetAt(headline.window.resetsAt)
  const resetLabel =
    resetsAt === null
      ? null
      : (formatLocalizedResetDuration(resetsAt, now, intlLocale) ??
        t('auto.components.status.bar.InlineUsageBars.now', 'now'))
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2">
      {showScoped && scoped ? (
        <ScopedUsageFlag p={p} section={scoped} display={display} />
      ) : resetLabel ? (
        <span
          data-usage-reset
          aria-label={formatResetsInCaption(resetsAt, now, intlLocale, t) ?? undefined}
          className="text-[11px] text-muted-foreground @max-[340px]:hidden"
        >
          {resetLabel}
        </span>
      ) : null}
      <UsageBar
        usedPercent={headline.window.usedPercent}
        display={display}
        className="h-[5px] w-[30px]"
      />
      <UsageValue
        usedPercent={headline.window.usedPercent}
        display={display}
        className="w-9 text-right text-[12px] font-medium"
      />
    </span>
  )
}
