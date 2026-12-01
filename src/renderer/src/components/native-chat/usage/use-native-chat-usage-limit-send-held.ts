import { validResetAt } from '@/components/status-bar/usage/usage-reset-caption'
import type { NativeChatUsageLimitCut } from '../../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { useUsageLimitContinueClock } from './use-usage-limit-continue-clock'

/** The chat's one usage-limit clock for sends: held while a stop's Continue time (its reset, or
 *  earlier once the chat moved accounts) is known and still ahead. A missing time proves neither a
 *  hold nor room, so an unknown reset holds nothing, as on the host. */
export function useNativeChatUsageLimitSendHeld(
  cut: NativeChatUsageLimitCut | null | undefined,
  continueAt: number | undefined
): boolean {
  const at = cut ? (validResetAt(continueAt ?? cut.resetsAt) ?? undefined) : undefined
  const passed = useUsageLimitContinueClock(at)
  return at !== undefined && !passed
}
