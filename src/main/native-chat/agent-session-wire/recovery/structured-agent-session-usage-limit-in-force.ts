import type { HostUsageLimitCut } from './structured-agent-session-usage-limit-chain'
import type { UsageLimitAccountHolds } from './structured-agent-session-usage-limit-account-hold'

type Holds = Pick<
  UsageLimitAccountHolds,
  'withSwitchReset' | 'verdict' | 'bindingHolds' | 'attributionBinding' | 'attribute'
>

/** What a person's Resume sees of a usage limit: held while the chat's account is unsettled or the
 *  cut's Continue time (its reset, or the time an account move frees it) is known and ahead. */
export type UsageLimitResumeAuthority = {
  inForce: (sessionId: string, cut: HostUsageLimitCut | null) => Promise<boolean>
  /** The account the decision was made under still holds: checked again just before writing. */
  settled: (sessionId: string) => boolean
}

/** Attributes the chat first when the sweep has not (a chat just opened) or its account moved since,
 *  so a switch that freed it is seen; attribution that does not settle holds. A genuinely unknown
 *  reset, with the account settled, holds nothing. The boundary is the reset itself, as Continue's. */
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
  if (!usageLimitAttributionSettled(holds, host, id)) {
    await holds.attribute(id, host, read, now())
    if (!usageLimitAttributionSettled(holds, host, id)) {
      return true
    }
  }
  const cut = holds.withSwitchReset(id, read)
  if (cut.resetsAt === undefined || !Number.isFinite(cut.resetsAt)) {
    return false
  }
  const at = now()
  const hold = holds.verdict(id, { ...cut, resetsAt: cut.resetsAt }, at)
  return !hold.unknownReset && at < hold.resetsAt
}

export function usageLimitResumeAuthority(
  holds: Holds,
  host: Parameters<Holds['attribute']>[1],
  now: () => number
): UsageLimitResumeAuthority {
  return {
    inForce: (id, read) => usageLimitInForce(holds, host, id, read, now),
    settled: (id) => usageLimitAttributionSettled(holds, host, id)
  }
}

function usageLimitAttributionSettled(
  holds: Pick<Holds, 'bindingHolds' | 'attributionBinding'>,
  host: Parameters<Holds['attribute']>[1],
  id: string
): boolean {
  return holds.bindingHolds(id, host, holds.attributionBinding(id))
}
