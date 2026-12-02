// Continuation handoff projection & single-read journal_text_tail performance contracts:
// - Handoff SQL block projection must execute without USE TEMP B-TREE and bound parsed bytes at N / 10N blocks.
// - A streamed message rejected during the tail pass must read journal_text_tail at most once.
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from '../../sqlite/sync-database'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { runJournalTransaction } from './database/journal-database'
import { writeJournalDomainCurrentItem } from './journal-domain-current-item'
import { migrateJournalDomainSchema } from './journal-domain-schema'
import { readJournalDomainContinuation } from './journal-sql-continuation-context'
import { EXPORT_HANDOFF_PAYLOAD } from './journal-sql-continuation-payload'
import { appendJournalTextTail } from './journal-text-tail'

const TARGET = { sessionId: 'chat-perf-fallback', epoch: 'epoch-1' }

afterEach(() => {
  vi.restoreAllMocks()
})

describe('continuation handoff projection and single-read tail performance contracts', () => {
  it('projects handoff message blocks with zero USE TEMP B-TREE and bounded parsed bytes at N (1,000) and 10N (10,000) blocks', () => {
    const db = new Database(':memory:')
    try {
      migrateJournalDomainSchema(db)
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
          SELECT ${EXPORT_HANDOFF_PAYLOAD} AS payload_json
          FROM journal_items INDEXED BY journal_items_visible_position
          WHERE session_id=? AND epoch=? AND hidden=0 AND sequence>?
            AND owner_fence<? AND item_id<>?
          ORDER BY sequence DESC, sequence_index DESC, ordinal DESC LIMIT 256`
        )
        .all(TARGET.sessionId, TARGET.epoch, 0, 2, 'current') as { detail?: string }[]
      const planText = planRows.map((row) => String(row.detail ?? '')).join('\n')
      expect(planText).not.toMatch(/USE TEMP B-TREE/i)

      const observedBytes: number[] = []
      for (const blockCount of [1_000, 10_000]) {
        db.prepare(`DELETE FROM journal_items`).run()
        db.prepare(`DELETE FROM journal_chat_state`).run()
        db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
          VALUES(?,?,?,?,1)`).run(TARGET.sessionId, 'workspace-perf', TARGET.epoch, 1)
        const blocks: ({ type: 'text'; text: string } | { type: 'image-ref'; url: string })[] = [
          { type: 'text', text: '   \n  ' },
          { type: 'text', text: `FIRST-PROSE ${'f'.repeat(20_000)}` },
          { type: 'image-ref', url: 'https://cdn.example.com/first.png' },
          ...Array.from({ length: blockCount - 5 }, (_, i) => ({
            type: 'text' as const,
            text: `middle-${i}-${'x'.repeat(80)}`
          })),
          { type: 'image-ref', url: 'https://cdn.example.com/last.png' },
          { type: 'text', text: `LAST-PROSE ${'l'.repeat(20_000)}` }
        ]
        runJournalTransaction(db, () => {
          writeJournalDomainCurrentItem(db, TARGET, {
            item: {
              itemId: 'assistant-many-blocks',
              revision: 1,
              sequence: 1,
              observedAt: 1,
              body: { kind: 'message', role: 'assistant', blocks }
            },
            hidden: false,
            ownerFence: 1
          })
        })

        let parsedBytes = 0
        const realParse = JSON.parse
        vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
          if (typeof text === 'string' && text.includes('assistant-many-blocks')) {
            parsedBytes += Buffer.byteLength(text, 'utf8')
          }
          return realParse(text, reviver)
        })

        const result = readJournalDomainContinuation(db, TARGET, {
          kind: 'continuation-context',
          boundary: {
            beforeFence: 2,
            excludeSubmission: 'current',
            maxReplyBytes: 128 * 1024,
            excludeStatus: true,
            maxScanRows: 256
          }
        })
        vi.restoreAllMocks()
        expect(result.kind).toBe('continuation-context')
        if (result.kind !== 'continuation-context') {
          return
        }
        const assistant = result.context.items.find(
          (item) => item.itemId === 'assistant-many-blocks'
        )
        expect(assistant?.body.kind).toBe('message')
        if (assistant?.body.kind === 'message') {
          expect(assistant.body.blocks).toHaveLength(4)
          expect(assistant.body.blocks[0]?.type).toBe('text')
          expect(assistant.body.blocks[1]).toEqual({
            type: 'image-ref',
            url: 'https://cdn.example.com/first.png'
          })
          expect(assistant.body.blocks[2]).toEqual({
            type: 'image-ref',
            url: 'https://cdn.example.com/last.png'
          })
          expect(assistant.body.blocks[3]?.type).toBe('text')
        }
        expect(parsedBytes).toBeLessThan(48 * 1024)
        observedBytes.push(parsedBytes)
      }
      expect(observedBytes[1]).toBe(observedBytes[0])
    } finally {
      vi.restoreAllMocks()
      db.close()
    }
  })

  it('reads journal_text_tail at most once when a 64 KiB or 640 KiB streamed message is rejected during the tail pass', () => {
    for (const totalBytes of [64 * 1024, 640 * 1024]) {
      const db = new Database(':memory:')
      try {
        migrateJournalDomainSchema(db)
        db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
          VALUES(?,?,?,?,1)`).run(TARGET.sessionId, 'workspace-perf', TARGET.epoch, 3)
        const baseBytes = Math.ceil(totalBytes * 0.6)
        const tailBytes = totalBytes - baseBytes
        runJournalTransaction(db, () => {
          writeJournalDomainCurrentItem(db, TARGET, {
            item: {
              itemId: 'submission:m-origin',
              revision: 1,
              sequence: 1,
              observedAt: 1,
              body: {
                kind: 'message',
                role: 'user',
                blocks: [{ type: 'text', text: 'Summarize the migration plan.' }]
              }
            },
            hidden: false,
            ownerFence: 1
          })
          const baseText = `STREAM-START ${'b'.repeat(baseBytes)}`
          const streamedBase: AgentJournalRenderItem = {
            itemId: 'assistant-streamed',
            revision: 1,
            sequence: 2,
            observedAt: 2,
            body: {
              kind: 'message',
              role: 'assistant',
              blocks: [{ type: 'text', text: baseText }]
            }
          }
          writeJournalDomainCurrentItem(db, TARGET, {
            item: streamedBase,
            hidden: false,
            ownerFence: 1
          })
          const appended = appendJournalTextTail(db, TARGET, {
            ...streamedBase,
            revision: 2,
            body: {
              kind: 'message',
              role: 'assistant',
              blocks: [{ type: 'text', text: `${baseText}${'s'.repeat(tailBytes)} STREAM-END` }]
            }
          })
          expect(appended).toBe(true)
          writeJournalDomainCurrentItem(db, TARGET, {
            item: {
              itemId: 'tool-latest',
              revision: 1,
              sequence: 3,
              observedAt: 3,
              body: {
                kind: 'tool-call',
                name: 'shell',
                callId: 'tool-latest',
                input: { command: 'echo ok' },
                state: 'completed',
                output: {
                  head: 't'.repeat(24 * 1024),
                  byteLength: 24 * 1024,
                  digest: 'd-tool-latest',
                  truncated: false
                }
              }
            },
            hidden: false,
            ownerFence: 1
          })
        })

        let textTailReads = 0
        const realPrepare = db.prepare.bind(db)
        vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
          if (sql.includes('journal_text_tail')) {
            textTailReads++
          }
          return realPrepare(sql)
        })

        const maxReplyBytes = 48 * 1024
        const result = readJournalDomainContinuation(db, TARGET, {
          kind: 'continuation-context',
          boundary: {
            beforeFence: 2,
            excludeSubmission: 'current',
            maxReplyBytes,
            excludeStatus: true,
            maxScanRows: 256
          }
        })
        expect(result.kind).toBe('continuation-context')
        if (result.kind !== 'continuation-context') {
          return
        }
        expect(textTailReads).toBeLessThanOrEqual(1)
        const ids = result.context.items.map((item) => item.itemId)
        expect(ids).toContain('submission:m-origin')
        expect(ids).toContain('assistant-streamed')
        expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
          maxReplyBytes
        )
      } finally {
        vi.restoreAllMocks()
        db.close()
      }
    }
  })
})
