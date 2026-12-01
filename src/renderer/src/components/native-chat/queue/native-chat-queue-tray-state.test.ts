import { expect, it } from 'vitest'
import { nativeChatQueueTrayState } from './native-chat-queue-tray-state'
import {
  queuedMessagesClearIds,
  type QueuedMessageCard
} from '../../../../../shared/agent-session/view/structured-agent-session-queued-cards'
import { composerQueuedCards } from '../../../../../shared/agent-session/view/structured-agent-session-waiting-agent-mail'
import type { NativeChatMessage } from '../../../../../shared/native-chat/native-chat-types'

const stopped = { reason: 'stopped' }
const failed = { reason: 'failed' }
const limit = (autoResumes: boolean, waiting = true) => ({ autoResumes, waiting })

it('never draws a header without rows, whatever holds the mail the transcript draws', () => {
  for (const pause of [null, stopped, failed]) {
    for (const usageLimit of [null, limit(true), limit(false)]) {
      expect(nativeChatQueueTrayState({ count: 0, pause, usageLimit })).toEqual({ kind: 'hidden' })
    }
  }
})

it('lets the usage-limit card own the wait: no Paused, no Resume, whatever the pause', () => {
  for (const pause of [null, stopped, failed]) {
    expect(nativeChatQueueTrayState({ count: 3, pause, usageLimit: limit(true) })).toEqual({
      kind: 'limit',
      autoResumes: true,
      waiting: true
    })
    expect(nativeChatQueueTrayState({ count: 1, pause, usageLimit: limit(false) })).toEqual({
      kind: 'limit',
      autoResumes: false,
      waiting: true
    })
    // Past the reset, rows may send again; the card's Continue still owns the queue.
    expect(nativeChatQueueTrayState({ count: 1, pause, usageLimit: limit(false, false) })).toEqual({
      kind: 'limit',
      autoResumes: false,
      waiting: false
    })
  }
})

it('names why other pauses hold the queue, and keeps a newer host reason as a plain pause', () => {
  expect(nativeChatQueueTrayState({ count: 3, pause: stopped, usageLimit: null })).toEqual({
    kind: 'paused',
    reason: 'stopped'
  })
  expect(nativeChatQueueTrayState({ count: 1, pause: failed, usageLimit: null })).toEqual({
    kind: 'paused',
    reason: 'failed'
  })
  expect(
    nativeChatQueueTrayState({ count: 1, pause: { reason: 'later' }, usageLimit: null })
  ).toEqual({ kind: 'paused', reason: null })
  expect(nativeChatQueueTrayState({ count: 2, pause: null, usageLimit: null })).toEqual({
    kind: 'queued'
  })
})

const card = (messageId: string, hold: QueuedMessageCard['hold'] = 'turn') => ({ messageId, hold })
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: composerQueuedCards reads only queuedMessageId.
const mailRow = (id: string) => ({ queuedMessageId: id }) as NativeChatMessage

it('Clear deletes only what the tray shows, never mail the transcript draws', () => {
  const held = [card('mail'), card('mine'), card('edited-mail'), card('on-its-way', 'sending')]
  const mail = [mailRow('mail'), mailRow('edited-mail')]
  expect(queuedMessagesClearIds(composerQueuedCards(held, mail, undefined).cards)).toEqual(['mine'])
  // Mail open in the tray's editor is the tray's to clear.
  expect(queuedMessagesClearIds(composerQueuedCards(held, mail, 'edited-mail').cards)).toEqual([
    'mine',
    'edited-mail'
  ])
})
