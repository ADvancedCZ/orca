import type { HostUsageLimitCut } from './structured-agent-session-usage-limit-chain'
import type { UsageLimitAccountHolds } from './structured-agent-session-usage-limit-account-hold'

type Holds = Pick<
  UsageLimitAccountHolds,
  'withSwitchReset' | 'verdict' | 'bindingHolds' | 'attributionBinding' | 'attribute'
>

/** The cut still stops the chat: its reset, or the time an account move frees it, is known and
 *  ahead. Attributes the chat first when the sweep has not yet (a chat just opened) or its account
 *  moved since, so a switch that freed it is seen. An unknown reset never holds. */
export async function usageLimitInForce(
  holds: Holds,
  host: Parameters<Holds['attribute']>[1],
  id: string,
  read: HostUsageLimitCut | null,
  now: () => number
): Promise<boolean> {
  if (!read) {
    return false
  }
  if (!holds.bindingHolds(id, host, holds.attributionBinding(id))) {
    await holds.attribute(id, host, read, now())
  }
  const cut = holds.withSwitchReset(id, read)
  if (cut.resetsAt === undefined || !Number.isFinite(cut.resetsAt)) {
    return false
  }
  const at = now()
  const hold = holds.verdict(id, { ...cut, resetsAt: cut.resetsAt }, at)
  return !hold.unknownReset && at < hold.resetsAt
}
