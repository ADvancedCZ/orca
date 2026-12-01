import type { SqlAgentSessionJournal as AgentSessionJournal } from '../../agent-session-journal/journal-sql-store'
import {
  failureHoldsMail,
  queuePauseLiftOnItsWay
} from '../../agent-session-journal/queued-messages/queued-message-pause'
import type { HostUsageLimitCut } from '../recovery/structured-agent-session-usage-limit-chain'
import { usageLimitContinueIdentity } from '../recovery/structured-agent-session-usage-limit-chain'
import { structuredQueuePauses } from './structured-agent-session-queued-pause'

type GuardJournal = Pick<AgentSessionJournal, 'queuedMessages' | 'reads'>

const cutIdentity = (cut: HostUsageLimitCut | null): string | null =>
  cut && usageLimitContinueIdentity(cut)

/** A Resume now would send into a usage limit: the limit is still in force, or a send that lifts its
 *  pause (a Continue) is on its way, which delivers first; refused or withdrawn, the pause stays.
 *  The cut is read again after the account check: one that moved meanwhile waits for a new Resume. */
export async function structuredQueueResumeHeldByUsageLimit(
  journal: GuardJournal,
  sessionId: string,
  inForce: ((sessionId: string, cut: HostUsageLimitCut | null) => Promise<boolean>) | undefined
): Promise<boolean> {
  const cut = await journal.reads.usageLimitCut()
  if (inForce && (await inForce(sessionId, cut))) {
    return true
  }
  if (cutIdentity(await journal.reads.usageLimitCut()) !== cutIdentity(cut)) {
    return true
  }
  const limitPause = (await structuredQueuePauses(journal)).find(failureHoldsMail)
  return (
    limitPause !== undefined &&
    queuePauseLiftOnItsWay(limitPause, await journal.reads.pendingSubmissions())
  )
}
