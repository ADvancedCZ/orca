import type { NativeChatUsageLimitShown } from '../usage/native-chat-usage-limit-shown-context'

/** What the queue tray above the composer shows. */
export type NativeChatQueueTrayState =
  | { kind: 'hidden' }
  | { kind: 'queued' }
  /** The usage-limit card owns the wait: no Resume, and the queue drains once the chat continues. */
  | { kind: 'limit'; autoResumes: boolean }
  /** Null for a pause reason this renderer doesn't know (a newer host's). */
  | { kind: 'paused'; reason: 'stopped' | 'failed' | null }

/** No header without rows: mail held alone is drawn in the transcript, which carries it. */
export function nativeChatQueueTrayState(input: {
  count: number
  pause: { reason: string } | null
  usageLimit: NativeChatUsageLimitShown | null
}): NativeChatQueueTrayState {
  if (input.count === 0) {
    return { kind: 'hidden' }
  }
  if (input.usageLimit) {
    return { kind: 'limit', autoResumes: input.usageLimit.autoResumes }
  }
  if (input.pause) {
    const { reason } = input.pause
    return { kind: 'paused', reason: reason === 'stopped' || reason === 'failed' ? reason : null }
  }
  return { kind: 'queued' }
}
