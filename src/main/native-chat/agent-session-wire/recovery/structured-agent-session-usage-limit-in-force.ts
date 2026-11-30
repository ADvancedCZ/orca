import type { HostUsageLimitCut } from './structured-agent-session-usage-limit-chain'
import type { UsageLimitAccountHolds } from './structured-agent-session-usage-limit-account-hold'

/** The cut still stops the chat: its reset, or the time an account move frees it, is known and
 *  ahead. An unknown reset never holds, so the person's Resume is not refused on a guess. */
export function usageLimitInForce(
  holds: Pick<UsageLimitAccountHolds, 'withSwitchReset' | 'verdict'>,
  id: string,
  read: HostUsageLimitCut | null,
  now: number
): boolean {
  const cut = read && holds.withSwitchReset(id, read)
  if (!cut || cut.resetsAt === undefined || !Number.isFinite(cut.resetsAt)) {
    return false
  }
  const hold = holds.verdict(id, { ...cut, resetsAt: cut.resetsAt }, now)
  return !hold.unknownReset && now < hold.resetsAt
}
