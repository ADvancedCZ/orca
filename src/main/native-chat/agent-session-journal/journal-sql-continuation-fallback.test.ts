import { expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { migrateJournalDomainSchema } from './journal-domain-schema'
import { writeJournalDomainCurrentItem } from './journal-domain-current-item'
import { runJournalTransaction } from './database/journal-database'
import { readJournalDomainContinuation } from './journal-sql-continuation-context'
import { appendJournalTextTail } from './journal-text-tail'

const target = { sessionId: 'chat', epoch: 'epoch' }

function makeTool(
  itemId: string,
  sequence: number,
  output: string,
  input: Record<string, unknown>
): AgentJournalRenderItem {
  return {
    itemId,
    revision: 1,
    sequence,
    observedAt: sequence,
    body: {
      kind: 'tool-call',
      name: 'shell',
      callId: itemId,
      input,
      state: 'completed',
      output: {
        head: output,
        byteLength: Buffer.byteLength(output, 'utf8'),
        digest: `d-${itemId}`,
        truncated: false
      }
    }
  }
}

function openDb(items: readonly AgentJournalRenderItem[]): Database.Database {
  const db = new Database(':memory:')
  migrateJournalDomainSchema(db)
  db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
    VALUES(?,?,?,?,1)`).run(
    target.sessionId,
    'workspace',
    target.epoch,
    Math.max(0, ...items.map((item) => item.sequence))
  )
  runJournalTransaction(db, () => {
    for (const item of items) {
      writeJournalDomainCurrentItem(db, target, { item, hidden: false, ownerFence: 1 })
    }
  })
  return db
}

it('recovers earlier user prompts and assistant prose behind a tool-heavy tail exceeding maxScanRows', () => {
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-1',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Investigate the checkout race condition' }]
    }
  }
  const assistantProse: AgentJournalRenderItem = {
    itemId: 'assistant-1',
    revision: 1,
    sequence: 2,
    observedAt: 2,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'I found the lock ordering bug in payment.ts.' }]
    }
  }
  const tools = Array.from({ length: 300 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 3, 'ok', { command: `step ${i + 1}` })
  )
  const db = openDb([userPrompt, assistantProse, ...tools])
  try {
    const result = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 128 * 1024,
        excludeStatus: true,
        maxScanRows: 256
      }
    })
    expect(result.kind).toBe('continuation-context')
    if (result.kind !== 'continuation-context') {
      return
    }
    expect(result.context.truncated).toBe(true)
    const ids = result.context.items.map((item) => item.itemId)
    expect(ids[0]).toBe('submission:m-1')
    expect(ids[1]).toBe('assistant-1')
    expect(ids.at(-1)).toBe('tool-300')
    expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
      128 * 1024
    )
  } finally {
    db.close()
  }
})

it('recovers earlier user prompts and assistant prose when fewer than maxScanRows large tool calls exhaust maxReplyBytes', () => {
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-1',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Original user request before large tools' }]
    }
  }
  const assistantProse: AgentJournalRenderItem = {
    itemId: 'assistant-1',
    revision: 1,
    sequence: 2,
    observedAt: 2,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'Initial assistant analysis before running tools' }]
    }
  }
  const tools = Array.from({ length: 20 }, (_, i) =>
    makeTool(`big-tool-${i + 1}`, i + 3, 'o'.repeat(4_000), { payload: 'x'.repeat(12_000) })
  )
  const db = openDb([userPrompt, assistantProse, ...tools])
  try {
    const maxReplyBytes = 64 * 1024
    const result = readJournalDomainContinuation(db, target, {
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
    expect(result.context.truncated).toBe(true)
    const ids = result.context.items.map((item) => item.itemId)
    expect(ids).toContain('submission:m-1')
    expect(ids).toContain('assistant-1')
    expect(ids[0]).toBe('submission:m-1')
    expect(ids[1]).toBe('assistant-1')
    expect(ids.at(-1)).toBe('big-tool-20')
    expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
      maxReplyBytes
    )
  } finally {
    db.close()
  }
})

it('recovers an earlier user prompt behind 300 tool calls even when final assistant prose is at the tail', () => {
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-1',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Refactor the auth middleware' }]
    }
  }
  const tools = Array.from({ length: 300 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 2, 'ok', { command: `step ${i + 1}` })
  )
  const finalAssistant: AgentJournalRenderItem = {
    itemId: 'assistant-final',
    revision: 1,
    sequence: 302,
    observedAt: 302,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: 'Refactor complete and verified.' }]
    }
  }
  const db = openDb([userPrompt, ...tools, finalAssistant])
  try {
    const result = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 128 * 1024,
        excludeStatus: true,
        maxScanRows: 256
      }
    })
    expect(result.kind).toBe('continuation-context')
    if (result.kind !== 'continuation-context') {
      return
    }
    const ids = result.context.items.map((item) => item.itemId)
    expect(ids[0]).toBe('submission:m-1')
    expect(ids.at(-1)).toBe('assistant-final')
  } finally {
    db.close()
  }
})

it('detects imported user-prompt history behind a tool-heavy tail on checkHistoryOnly', () => {
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'imported-user-1',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Imported prompt without submission attempt' }]
    }
  }
  const tools = Array.from({ length: 100 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 2, 'ok', { command: `step ${i + 1}` })
  )
  const db = openDb([userPrompt, ...tools])
  try {
    const result = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: '',
        checkHistoryOnly: true
      }
    })
    expect(result.kind).toBe('continuation-context')
    if (result.kind === 'continuation-context') {
      expect(result.context.hasConversationHistory).toBe(true)
    }
  } finally {
    db.close()
  }
})

it('preserves the user prompt when 16 large assistant prose messages precede a tool-heavy tail', () => {
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-1',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Audit the billing retry loop and explain all caps.' }]
    }
  }
  const proseMessages: AgentJournalRenderItem[] = Array.from({ length: 16 }, (_, i) => ({
    itemId: `assistant-${i + 1}`,
    revision: 1,
    sequence: i + 2,
    observedAt: i + 2,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: `Report ${i + 1}: ${'a'.repeat(10_000)}` }]
    }
  }))
  const tools = Array.from({ length: 300 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 18, 'ok', { command: `step ${i + 1}` })
  )
  const db = openDb([userPrompt, ...proseMessages, ...tools])
  try {
    const maxReplyBytes = 128 * 1024
    const result = readJournalDomainContinuation(db, target, {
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
    const ids = result.context.items.map((item) => item.itemId)
    expect(ids[0]).toBe('submission:m-1')
    expect(ids).toContain('assistant-16')
    expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
      maxReplyBytes
    )
  } finally {
    db.close()
  }
})

it('reclaims retained single-role tail bytes so the missing role is recovered within maxReplyBytes', () => {
  const maxReplyBytes = 128 * 1024
  for (const missingRole of ['user', 'assistant'] as const) {
    const earlier: AgentJournalRenderItem = {
      itemId: missingRole === 'user' ? 'submission:m-origin' : 'assistant-origin',
      revision: 1,
      sequence: 1,
      observedAt: 1,
      body: {
        kind: 'message',
        role: missingRole,
        blocks: [{ type: 'text', text: `ORIGIN-${missingRole}:${'q'.repeat(20 * 1024)}` }]
      }
    }
    const retainedRole = missingRole === 'user' ? 'assistant' : 'user'
    const retainedMessages: AgentJournalRenderItem[] = Array.from({ length: 16 }, (_, i) => ({
      itemId: `${retainedRole}-${i + 1}`,
      revision: 1,
      sequence: i + 2,
      observedAt: i + 2,
      body: {
        kind: 'message',
        role: retainedRole,
        blocks: [{ type: 'text', text: `Retained ${i + 1}: ${'r'.repeat(10 * 1024)}` }]
      }
    }))
    const tools = Array.from({ length: 30 }, (_, i) =>
      makeTool(`tool-${i + 1}`, i + 18, 'ok', { command: `step ${i + 1}` })
    )
    const db = openDb([earlier, ...retainedMessages, ...tools])
    try {
      const result = readJournalDomainContinuation(db, target, {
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
      const ids = result.context.items.map((item) => item.itemId)
      expect(ids[0]).toBe(earlier.itemId)
      expect(ids).toContain(`${retainedRole}-16`)
      expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
        maxReplyBytes
      )
    } finally {
      db.close()
    }
  }
})

it('charges hydrated journal_text_tail bytes against maxReplyBytes', () => {
  const maxReplyBytes = 128 * 1024
  const baseChunk = 'b'.repeat(16 * 1024)
  const tailChunk = 't'.repeat(15 * 1024)
  const messages: AgentJournalRenderItem[] = Array.from({ length: 10 }, (_, i) => ({
    itemId: `assistant-stream-${i + 1}`,
    revision: 1,
    sequence: i + 1,
    observedAt: i + 1,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: `base-${i + 1}:${baseChunk}` }]
    }
  }))
  const db = openDb(messages)
  try {
    runJournalTransaction(db, () => {
      for (const msg of messages) {
        const prefixText =
          msg.body.kind === 'message' && msg.body.blocks[0]?.type === 'text'
            ? msg.body.blocks[0].text
            : ''
        const appended = appendJournalTextTail(db, target, {
          ...msg,
          revision: 2,
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: `${prefixText}${tailChunk}` }]
          }
        })
        expect(appended).toBe(true)
      }
    })
    const result = readJournalDomainContinuation(db, target, {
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
    expect(result.context.truncated).toBe(true)
    const serializedBytes = Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')
    expect(serializedBytes).toBeLessThanOrEqual(maxReplyBytes)
    const latest = result.context.items.at(-1)
    expect(latest?.itemId).toBe('assistant-stream-10')
    expect(
      latest?.body.kind === 'message' &&
        latest.body.blocks[0]?.type === 'text' &&
        latest.body.blocks[0].text.endsWith(tailChunk)
    ).toBe(true)
  } finally {
    db.close()
  }
})

it('preserves middle prose surrounded by inline images on handoff and leaves 16 MiB replacement catch-up unclipped', () => {
  const image20k = `data:image/png;base64,${'I'.repeat(20 * 1024)}`
  const fiveBlockMessage: AgentJournalRenderItem = {
    itemId: 'assistant-mixed',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [
        { type: 'image-ref', url: image20k },
        { type: 'image-ref', url: image20k },
        { type: 'text', text: 'CRITICAL FINDING: race in lock acquisition.' },
        { type: 'image-ref', url: image20k },
        { type: 'image-ref', url: image20k }
      ]
    }
  }
  const eightBlockMessage: AgentJournalRenderItem = {
    itemId: 'assistant-eight',
    revision: 1,
    sequence: 2,
    observedAt: 2,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: Array.from({ length: 8 }, (_, i) => ({
        type: 'text' as const,
        text: `Block ${i + 1}: ${'p'.repeat(10 * 1024)}`
      }))
    }
  }
  const db = openDb([fiveBlockMessage, eightBlockMessage])
  try {
    // 1. Provider handoff (excludeStatus: true) drops inline image blobs and preserves the middle prose.
    const handoff = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 128 * 1024,
        excludeStatus: true,
        maxScanRows: 256
      }
    })
    expect(handoff.kind).toBe('continuation-context')
    if (handoff.kind === 'continuation-context') {
      const mixed = handoff.context.items.find((item) => item.itemId === 'assistant-mixed')
      expect(mixed?.body.kind).toBe('message')
      if (mixed?.body.kind === 'message') {
        expect(mixed.body.blocks).toEqual([
          { type: 'text', text: 'CRITICAL FINDING: race in lock acquisition.' }
        ])
      }
    }

    // 2. Replacement catch-up (excludeStatus omitted, 16 MiB budget) retains all 8 blocks unclipped.
    const catchup = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 16 * 1024 * 1024
      }
    })
    expect(catchup.kind).toBe('continuation-context')
    if (catchup.kind === 'continuation-context') {
      expect(catchup.context.truncated).toBe(false)
      const eight = catchup.context.items.find((item) => item.itemId === 'assistant-eight')
      expect(eight?.body.kind === 'message' && eight.body.blocks).toHaveLength(8)
    }
  } finally {
    db.close()
  }
})

it('budgets JSON escape expansion for NUL-heavy messages and never evicts recent context on failed admission', () => {
  const maxReplyBytes = 128 * 1024
  const nulPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-nul',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: `START-NUL${'\u0000'.repeat(20_000)}END-NUL` }]
    }
  }
  const assistants: AgentJournalRenderItem[] = Array.from({ length: 10 }, (_, i) => ({
    itemId: `assistant-${i}`,
    revision: 1,
    sequence: i + 2,
    observedAt: i + 2,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: `Report ${i}: ${'a'.repeat(10_000)}` }]
    }
  }))
  const latestAssistant: AgentJournalRenderItem = {
    itemId: 'assistant-latest-nul',
    revision: 1,
    sequence: 12,
    observedAt: 12,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'text', text: `LATEST-START${'\u0000'.repeat(13_000)}LATEST-END` }]
    }
  }
  const tools = Array.from({ length: 30 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 13, 'ok', { command: `step ${i + 1}` })
  )
  const db = openDb([nulPrompt, ...assistants, latestAssistant, ...tools])
  try {
    const result = readJournalDomainContinuation(db, target, {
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
    const ids = result.context.items.map((item) => item.itemId)
    expect(ids[0]).toBe('submission:m-nul')
    expect(ids).toContain('assistant-latest-nul')
    expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
      maxReplyBytes
    )
  } finally {
    db.close()
  }
})

it('preserves middle prose surrounded by whitespace-only text blocks during handoff projection', () => {
  const middleProse = `PROSE-HEAD ${'m'.repeat(70_000)} PROSE-TAIL`
  const message: AgentJournalRenderItem = {
    itemId: 'assistant-ws-padded',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [
        { type: 'text', text: '   \n\t  ' },
        { type: 'text', text: '\r\n   ' },
        { type: 'text', text: middleProse },
        { type: 'text', text: '   ' },
        { type: 'text', text: '\t\n' }
      ]
    }
  }
  const db = openDb([message])
  try {
    const result = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 128 * 1024,
        excludeStatus: true,
        maxScanRows: 256
      }
    })
    expect(result.kind).toBe('continuation-context')
    if (result.kind !== 'continuation-context') {
      return
    }
    const item = result.context.items.find((entry) => entry.itemId === 'assistant-ws-padded')
    expect(item?.body.kind).toBe('message')
    if (item?.body.kind === 'message') {
      expect(item.body.blocks).toHaveLength(1)
      const block = item.body.blocks[0]
      expect(block?.type).toBe('text')
      if (block?.type === 'text') {
        expect(block.text.startsWith('PROSE-HEAD')).toBe(true)
        expect(block.text.endsWith('PROSE-TAIL')).toBe(true)
      }
    }
  } finally {
    db.close()
  }
})

it('preserves compact https image-ref alongside clipped prose while dropping multi-MiB data URLs in SQL', () => {
  const compactUrl = 'https://cdn.example.com/diagrams/architecture-v2.png'
  const message: AgentJournalRenderItem = {
    itemId: 'assistant-compact-img',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: [
        { type: 'text', text: `ANALYSIS-START ${'p'.repeat(70_000)} ANALYSIS-END` },
        { type: 'image-ref', url: compactUrl, alt: 'Architecture diagram' },
        { type: 'image-ref', url: `data:image/png;base64,${'D'.repeat(2 * 1024 * 1024)}` }
      ]
    }
  }
  const db = openDb([message])
  try {
    const result = readJournalDomainContinuation(db, target, {
      kind: 'continuation-context',
      boundary: {
        beforeFence: 2,
        excludeSubmission: 'current',
        maxReplyBytes: 128 * 1024,
        excludeStatus: true,
        maxScanRows: 256
      }
    })
    expect(result.kind).toBe('continuation-context')
    if (result.kind !== 'continuation-context') {
      return
    }
    const item = result.context.items.find((entry) => entry.itemId === 'assistant-compact-img')
    expect(item?.body.kind).toBe('message')
    if (item?.body.kind === 'message') {
      expect(item.body.blocks).toHaveLength(2)
      expect(item.body.blocks[0]?.type).toBe('text')
      if (item.body.blocks[0]?.type === 'text') {
        expect(item.body.blocks[0].text.startsWith('ANALYSIS-START')).toBe(true)
        expect(item.body.blocks[0].text.endsWith('ANALYSIS-END')).toBe(true)
      }
      expect(item.body.blocks[1]).toEqual({
        type: 'image-ref',
        url: compactUrl,
        alt: 'Architecture diagram'
      })
    }
  } finally {
    db.close()
  }
})

it('prioritizes assistant prose over image-ref during tight reclamation trimming with owner metadata', () => {
  const maxReplyBytes = 1_400
  const userPrompt: AgentJournalRenderItem = {
    itemId: 'submission:m-tight',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: `USER-PROMPT ${'u'.repeat(700)}` }]
    }
  }
  const assistantWithImageFirst: AgentJournalRenderItem = {
    itemId: 'assistant-img-first',
    revision: 1,
    sequence: 2,
    observedAt: 2,
    body: {
      kind: 'message',
      role: 'assistant',
      itemOwner: { botId: 'bot-research-1', name: 'Research Bot' },
      blocks: [
        {
          type: 'image-ref',
          url: `https://cdn.example.com/screenshots/${'x'.repeat(220)}.png`,
          alt: 'Screenshot before explanation'
        },
        {
          type: 'text',
          text: `PROSE-FIRST-START ${'a'.repeat(500)} PROSE-FIRST-END`
        }
      ]
    }
  }
  const tools = Array.from({ length: 10 }, (_, i) =>
    makeTool(`tool-${i + 1}`, i + 3, 'o'.repeat(400), { command: `step-${i + 1}` })
  )
  const db = openDb([userPrompt, assistantWithImageFirst, ...tools])
  try {
    const result = readJournalDomainContinuation(db, target, {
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
    expect(Buffer.byteLength(JSON.stringify(result.context.items), 'utf8')).toBeLessThanOrEqual(
      maxReplyBytes
    )
    const assistant = result.context.items.find((item) => item.itemId === 'assistant-img-first')
    expect(assistant?.body.kind).toBe('message')
    if (assistant?.body.kind === 'message') {
      const textBlock = assistant.body.blocks.find((block) => block.type === 'text')
      expect(textBlock?.type).toBe('text')
      if (textBlock?.type === 'text') {
        expect(textBlock.text.includes('PROSE-FIRST-START')).toBe(true)
      }
    }
  } finally {
    db.close()
  }
})
