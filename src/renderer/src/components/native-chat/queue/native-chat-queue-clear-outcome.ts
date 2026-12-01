import type { AgentSessionQueuedMessageDeleteResult } from '../../../../../shared/agent-session/requests/agent-session-queued-message-wire'
import type { StructuredAgentSessionWriteOutcome } from '../session/structured/writes/use-structured-agent-session-mutate'

type ClearResult = PromiseSettledResult<
  StructuredAgentSessionWriteOutcome<AgentSessionQueuedMessageDeleteResult>
>

/** What a Clear tells the person: the first refusal's own words; otherwise, when a delete threw or
 *  was never dispatched, that some messages stayed ('partial'); and whether a card had already gone
 *  out. `cleared` only when every delete is confirmed and none was already sent. */
export function queuedMessagesClearOutcome(results: readonly ClearResult[]): {
  cleared: boolean
  dispatched: boolean
  notice: string | 'partial' | null
} {
  const dispatched = results.some(
    (result) =>
      result.status === 'fulfilled' &&
      result.value.kind === 'done' &&
      !result.value.value.deleted &&
      result.value.value.disposition === 'dispatched'
  )
  const done = (result: ClearResult): boolean =>
    result.status === 'fulfilled' && result.value.kind === 'done'
  let notice: string | 'partial' | null = null
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value.kind === 'not-done') {
      notice = result.value.notice
      break
    }
    if (!done(result)) {
      notice ??= 'partial'
    }
  }
  return { cleared: !dispatched && results.every(done), dispatched, notice }
}
