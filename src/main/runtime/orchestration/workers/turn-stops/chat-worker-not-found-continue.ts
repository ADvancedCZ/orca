import { createHash } from 'node:crypto'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { readAgentJournalTurn } from '../../../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { structuredAgentSessionMessageSendMutation } from '../../../../../shared/agent-session/requests/structured-agent-session-send-mutation'
import { getStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { RestartContinuationSupersededError } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation'
import { isUsageLimitChatOpen } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type { ChatRequestError } from './chat-worker-error-words'
import { stopReportId } from './worker-turn-stop-report'

// The bundle must stay ASCII, so the warning sign is escaped.
export const ANTIGRAVITY_NOT_FOUND_WARNING =
  '\u26a0 NOT_FOUND (code 404): Requested entity was not found.'

const AUTO_CONTINUE_CALLER = { callerKey: 'trusted-local:worker-auto-continue' } as const

export type AntigravityNotFoundContinueOutcome =
  | 'continued'
  | 'already-continued-this-turn'
  | 'budget-spent'
  | 'superseded'
  | 'unavailable'
  | 'refused'

type InFlightContinue = {
  requestId: string
  promise: Promise<AntigravityNotFoundContinueOutcome>
}

const inFlightByDispatch = new Map<string, InFlightContinue>()

/** Only the exact whole-warning NOT_FOUND (code 404) failed turn on an Antigravity worker. */
export function isAntigravityNotFoundTurn(
  request: Pick<StructuredAgentSessionRequestFailure, 'agent' | 'kind' | 'outcome' | 'death'>,
  error: Pick<ChatRequestError, 'text' | 'detail' | 'kind'>
): boolean {
  return (
    request.agent === 'antigravity' &&
    request.kind === 'turn' &&
    request.outcome === 'failure' &&
    request.death === undefined &&
    error.kind === undefined &&
    error.detail === undefined &&
    error.text.trim() === ANTIGRAVITY_NOT_FOUND_WARNING
  )
}

/** One stable report ID per Dispatch: O(1) lookup derives whether this Dispatch already used its one continue. */
export function autoContinueReportId(dispatchId: string): string {
  return stopReportId(dispatchId, 'antigravity-not-found-auto-continue')
}

/** The failed turn ID this Dispatch already auto-continued, or null if it never has. */
export function readAutoContinuedRequestId(db: OrchestrationDb, dispatchId: string): string | null {
  const row = db.getMessageById(autoContinueReportId(dispatchId))
  if (!row) {
    return null
  }
  if (!row.payload) {
    return ''
  }
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: payload is JSON written by sendWorkerReport.
    const parsed = JSON.parse(row.payload) as { requestId?: unknown }
    return typeof parsed.requestId === 'string' ? parsed.requestId : ''
  } catch {
    return ''
  }
}

function autoContinueOperationId(
  at: number,
  dispatchId: string,
  sessionId: string,
  turnItemId: string
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([dispatchId, sessionId, turnItemId]))
    .digest('hex')
    .slice(0, 32)
  return `${Math.trunc(at).toString().padStart(13, '0')}-${digest}`
}

/** Runs at most one automatic continuation for a Dispatch; coalesces concurrent retries for the same turn. */
export async function runAntigravityNotFoundContinue(input: {
  db: OrchestrationDb
  dispatchId: string
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>
  isDispatchCurrent: () => boolean
  recordContinued: () => void
}): Promise<AntigravityNotFoundContinueOutcome> {
  const { db, dispatchId, request, isDispatchCurrent, recordContinued } = input
  const prior = readAutoContinuedRequestId(db, dispatchId)
  if (prior !== null) {
    return prior === request.id ? 'already-continued-this-turn' : 'budget-spent'
  }
  const existing = inFlightByDispatch.get(dispatchId)
  if (existing) {
    const result = await existing.promise
    if (existing.requestId === request.id) {
      return result === 'continued' ? 'already-continued-this-turn' : result
    }
    const after = readAutoContinuedRequestId(db, dispatchId)
    if (after !== null) {
      return after === request.id ? 'already-continued-this-turn' : 'budget-spent'
    }
  }
  const promise = attemptAutoContinue(db, dispatchId, request, isDispatchCurrent, recordContinued)
  inFlightByDispatch.set(dispatchId, { requestId: request.id, promise })
  try {
    return await promise
  } finally {
    if (inFlightByDispatch.get(dispatchId)?.promise === promise) {
      inFlightByDispatch.delete(dispatchId)
    }
  }
}

async function attemptAutoContinue(
  db: OrchestrationDb,
  dispatchId: string,
  request: Pick<StructuredAgentSessionRequestFailure, 'sessionId' | 'id'>,
  isDispatchCurrent: () => boolean,
  recordContinued: () => void
): Promise<AntigravityNotFoundContinueOutcome> {
  const prior = readAutoContinuedRequestId(db, dispatchId)
  if (prior !== null) {
    return prior === request.id ? 'already-continued-this-turn' : 'budget-spent'
  }
  if (!isDispatchCurrent()) {
    return 'superseded'
  }
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return 'unavailable'
  }
  const { sessionId } = request
  const record = host.deps.store.getRecord(sessionId)
  if (!record || !isUsageLimitChatOpen(host.deps.store, sessionId)) {
    return 'superseded'
  }
  const expectedRuntimeFence = record.lease.runtimeFence
  const at = host.deps.now?.() ?? Date.now()
  const mutation = structuredAgentSessionMessageSendMutation({
    sessionId,
    clientOperationId: autoContinueOperationId(at, dispatchId, sessionId, request.id),
    expectedRuntimeFence,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }]
    }
  })
  try {
    const result = await host.send(AUTO_CONTINUE_CALLER, {
      ...mutation,
      continuation: true,
      beforeRun: async (journal) => {
        const currentRecord = host.deps.store.getRecord(sessionId)
        if (
          !currentRecord ||
          currentRecord.lease.runtimeFence !== expectedRuntimeFence ||
          !isUsageLimitChatOpen(host.deps.store, sessionId) ||
          !isDispatchCurrent() ||
          readAutoContinuedRequestId(db, dispatchId) !== null
        ) {
          throw new RestartContinuationSupersededError()
        }
        const [failedTurn, newest, running, pending, userStop] = await Promise.all([
          journal.reads.item(request.id),
          journal.reads.newestTurn(),
          journal.reads.runningTurn(),
          journal.reads.pendingSubmissions(),
          journal.queuedMessages.userStopInForce()
        ])
        const turn = failedTurn ? readAgentJournalTurn(failedTurn.body) : null
        if (
          !failedTurn ||
          !turn ||
          turn.state !== 'completed' ||
          turn.outcome !== 'failure' ||
          newest?.turnId !== turn.turnId ||
          running !== null ||
          pending.length > 0 ||
          userStop !== null
        ) {
          throw new RestartContinuationSupersededError()
        }
        const { answer: sentAfter } = await journal.reads.input({
          kind: 'sent-after',
          sequence: failedTurn.sequence
        })
        if (sentAfter) {
          throw new RestartContinuationSupersededError()
        }
      }
    })
    if (!result.ok) {
      return result.refusal.details?.reason === 'continuationSuperseded' ? 'superseded' : 'refused'
    }
    recordContinued()
    return 'continued'
  } catch (error) {
    if (error instanceof RestartContinuationSupersededError) {
      return 'superseded'
    }
    console.warn('[orchestration] antigravity worker auto-continue failed', sessionId, error)
    return 'refused'
  }
}
