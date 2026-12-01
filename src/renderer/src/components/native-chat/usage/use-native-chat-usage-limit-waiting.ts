import { validResetAt } from '@/components/status-bar/usage/usage-reset-caption'
import type { NativeChatOrcaStopView } from '../messages/notices/native-chat-orca-stop-context'
import { useUsageLimitContinueClock } from './use-usage-limit-continue-clock'

/** A usage-limit stop is current and its Continue does not apply yet (an unknown reset waits too),
 *  so a send now fails at once. Reads the card's own clock: the reset, or earlier after a switch.
 *  `resetsAt` stands in when the view has no journal cut (fixtures). */
export function useNativeChatUsageLimitWaiting(
  view: Pick<
    NativeChatOrcaStopView,
    'usageLimitCut' | 'usageLimitTurnItemId' | 'usageLimitContinueAt'
  >,
  resetsAt?: number
): boolean {
  const limited =
    view.usageLimitCut !== undefined
      ? view.usageLimitCut !== null
      : view.usageLimitTurnItemId !== null
  const at = validResetAt(view.usageLimitContinueAt ?? view.usageLimitCut?.resetsAt ?? resetsAt)
  const passed = useUsageLimitContinueClock(limited ? (at ?? undefined) : undefined)
  return limited && !passed
}
