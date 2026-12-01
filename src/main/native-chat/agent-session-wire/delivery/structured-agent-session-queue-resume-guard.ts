import type { SqlAgentSessionJournal as AgentSessionJournal } from '../../agent-session-journal/journal-sql-store'
import {
  failureHoldsMail,
  queuePauseLiftOnItsWay
} from '../../agent-session-journal/queued-messages/queued-message-pause'
import type { HostUsageLimitCut } from '../recovery/structured-agent-session-usage-limit-chain'
import { usageLimitContinueIdentity } from '../recovery/structured-agent-session-usage-limit-chain'
import type { UsageLimitResumeAuthority } from '../recovery/structured-agent-session-usage-limit-in-force'
import { structuredQueuePauses } from './structured-agent-session-queued-pause'

type GuardJournal = Pick<AgentSessionJournal, 'queuedMessages' | 'reads'> & {
  reads: Pick<AgentSessionJournal['reads'], 'usageLimitCut' | 'pendingSubmissions'>
}

const cutIdentity = (cut: HostUsageLimitCut | null): string | null =>
  cut && usageLimitContinueIdentity(cut)

/** Whether a Resume must leave the queue held by a usage limit. Runs in the Resume's serialized
 *  mutation, before its write: the limit is in force or its account unsettled; or a send that lifts
 *  the usage-limit pause (a Continue) is on its way, whether or not the cut still reads (a pending
 *  send hides it), so that send delivers first and, refused or withdrawn, leaves the pause; or, at the
 *  write boundary, the cut or the account it was judged under moved. Refused, nothing is written and
 *  a new Resume decides again. */
export async function structuredQueueResumeHeldByUsageLimit(
  journal: GuardJournal,
  sessionId: string,
  limit: UsageLimitResumeAuthority | undefined
): Promise<boolean> {
  const cut = await journal.reads.usageLimitCut()
  if (limit && (await limit.inForce(sessionId, cut))) {
    return true
  }
  const limitPause = (await structuredQueuePauses(journal)).find(failureHoldsMail)
  if (limitPause && queuePauseLiftOnItsWay(limitPause, await journal.reads.pendingSubmissions())) {
    return true
  }
  if (cutIdentity(await journal.reads.usageLimitCut()) !== cutIdentity(cut)) {
    return true
  }
  return cut !== null && limit !== undefined && !limit.settled(sessionId)
}
