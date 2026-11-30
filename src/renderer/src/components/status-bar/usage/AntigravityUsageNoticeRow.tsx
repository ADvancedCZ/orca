import React, { useId } from 'react'
import { Info } from 'lucide-react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { getAgentLabel } from '@/lib/agent-catalog/agent-catalog'
import type { StatusBarUsageMode } from '../../../../../shared/status-bar/status-bar-usage-mode'

export function AntigravityUsageNoticeRow({
  mode
}: {
  mode: StatusBarUsageMode
}): React.JSX.Element {
  const t = useTranslate()
  const nameId = useId()
  const noteId = useId()
  const compact = mode === 'compact'
  const note = compact
    ? t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')
    : t(
        'auto.components.status.bar.UsageRosterPanel.antigravityWaiting',
        'Waiting for a CLI status line reading'
      )
  const info = (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Why a menu item: Radix menus move focus by arrow keys only, so the tooltip needs one to be reachable. */}
        <DropdownMenuItem
          data-antigravity-usage-info=""
          aria-labelledby={`${nameId} ${noteId}`}
          onSelect={(event) => event.preventDefault()}
          className="-m-0.5 size-5 shrink-0 justify-center"
        >
          <Info className="size-3" />
        </DropdownMenuItem>
      </TooltipTrigger>
      {/* Why end-aligned: the menu opens at the window's edge. */}
      <TooltipContent
        side="top"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        wrap="normal"
        className="max-w-60"
      >
        {t(
          'auto.components.status.bar.UsageRosterPanel.antigravitySetup',
          'Configure the Antigravity CLI status line to run orca antigravity-statusline, then use the CLI in an Orca terminal with agent hooks enabled.'
        )}
      </TooltipContent>
    </Tooltip>
  )

  return (
    <div
      role="group"
      aria-labelledby={`${nameId} ${noteId}`}
      data-antigravity-usage-notice={mode}
      className="flex w-full items-center px-3.5 py-2.5 text-[13px] leading-4 select-none"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2.5">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-secondary">
            <AgentIcon agent="antigravity" size={13} />
          </span>
          <span id={nameId} className="min-w-0 shrink truncate text-[13px] font-medium">
            {getAgentLabel('antigravity')}
          </span>
          {compact ? (
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <span id={noteId} className="text-[11px] text-muted-foreground">
                {note}
              </span>
              {info}
            </span>
          ) : null}
        </div>
        {compact ? null : (
          <span className="flex min-w-0 items-center gap-1 pl-[30px]">
            <span id={noteId} className="min-w-0 truncate text-[11px] text-muted-foreground">
              {note}
            </span>
            {info}
          </span>
        )}
      </div>
    </div>
  )
}
