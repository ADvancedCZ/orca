import type { Ref } from 'react'
import { AlertCircle, ChevronDown, ChevronUp, Clock, Pause, Play, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { QueuedMessagesPendingAction } from './use-structured-agent-session-queued-messages'
import { NativeChatPendingIcon } from './NativeChatPendingIcon'
import type { NativeChatQueueTrayState } from './native-chat-queue-tray-state'

type ShownTrayState = Exclude<NativeChatQueueTrayState, { kind: 'hidden' }>

function trayWords(
  tray: ShownTrayState,
  count: number,
  expanded: boolean,
  t: Translate
): { label: string; reason: string | null } {
  const queuedCount = t('components.native-chat.queuedMessages.queuedCount', '{{count}} queued', {
    count,
    defaultValue_one: '{{count}} queued'
  })
  switch (tray.kind) {
    case 'queued':
      // Rows already show how many are queued; only a collapsed list needs the count.
      return {
        label: expanded ? t('components.native-chat.queuedMessages.queued', 'Queued') : queuedCount,
        reason: null
      }
    case 'limit':
      // Past the reset with auto-continue off, the card's Continue is what sends them: no suffix.
      return {
        label: queuedCount,
        reason: tray.autoResumes
          ? t('components.native-chat.queuedMessages.autoResumes', 'auto-resumes')
          : tray.waiting
            ? t('components.native-chat.queuedMessages.waitsForLimit', 'waits for limit')
            : null
      }
    case 'paused':
      return {
        label: t('components.native-chat.queuedMessages.paused', 'Paused'),
        reason:
          tray.reason === 'stopped'
            ? t('components.native-chat.queuedMessages.pausedStopped', 'stopped')
            : tray.reason === 'failed'
              ? t('components.native-chat.queuedMessages.pausedFailed', 'failed')
              : null
      }
  }
}

function TrayIcon({ tray }: { tray: ShownTrayState }): React.JSX.Element | null {
  if (tray.kind === 'limit') {
    return <Clock className="size-3.5 shrink-0" aria-hidden />
  }
  if (tray.kind === 'paused') {
    return tray.reason === 'failed' ? (
      <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden />
    ) : (
      <Pause className="size-3.5 shrink-0" aria-hidden />
    )
  }
  return null
}

export function NativeChatQueueHeader({
  foldRef,
  tray,
  count,
  attentionCaption,
  queuePending,
  clearCapable,
  expanded,
  listId,
  onToggle,
  onClear,
  onResume
}: {
  foldRef: Ref<HTMLButtonElement>
  tray: ShownTrayState
  count: number
  attentionCaption: string | null
  queuePending: QueuedMessagesPendingAction | null
  clearCapable: boolean
  expanded: boolean
  listId: string
  onToggle: () => void
  onClear: () => void
  onResume: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const words = trayWords(tray, count, expanded, t)
  const held = tray.kind !== 'queued'
  const clearLabel = t('components.native-chat.queuedMessages.clear', 'Clear')
  return (
    // Same insets as the usage-limit card below, so the icon column and edges line up.
    <div data-native-chat-dock-pinned className="flex h-8 items-center gap-1 pr-2.5 pl-2">
      <button
        ref={foldRef}
        type="button"
        className="group/queue-header flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={onToggle}
      >
        <TrayIcon tray={tray} />
        <span className="flex min-w-0 items-baseline gap-1">
          <span className="shrink-0 font-medium text-foreground group-hover/queue-header:text-accent-foreground">
            {words.label}
          </span>
          {words.reason ? (
            <span className="min-w-0 truncate text-chat-foreground-faint">
              <span aria-hidden>· </span>
              {words.reason}
            </span>
          ) : null}
        </span>
        {expanded ? (
          <ChevronUp className="size-3 shrink-0" aria-hidden />
        ) : (
          <ChevronDown className="size-3 shrink-0" aria-hidden />
        )}
        {attentionCaption ? (
          <span className="flex min-w-0 items-center gap-1 text-destructive">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{attentionCaption}</span>
          </span>
        ) : null}
      </button>
      {held ? (
        // Each greys during the other: a Resume would send the cards a Clear is deleting.
        <Button
          type="button"
          variant="chat-tool"
          size="xs"
          disabled={!clearCapable || queuePending !== null}
          onClick={onClear}
          title={clearLabel}
        >
          <NativeChatPendingIcon pending={queuePending === 'clear'} className="size-3">
            <Trash2 className="size-3" />
          </NativeChatPendingIcon>
          {/* Beside Resume in a narrow chat, Clear keeps only its icon so the pause's reason fits. */}
          <span className={tray.kind === 'paused' ? '@max-[22rem]:sr-only' : undefined}>
            {clearLabel}
          </span>
        </Button>
      ) : null}
      {tray.kind === 'paused' ? (
        <Button
          type="button"
          variant="default"
          size="xs"
          disabled={queuePending !== null}
          onClick={onResume}
        >
          <NativeChatPendingIcon pending={queuePending === 'resume'} className="size-3">
            <Play className="size-3" />
          </NativeChatPendingIcon>
          {t('components.native-chat.queuedMessages.resume', 'Resume')}
        </Button>
      ) : null}
    </div>
  )
}
