import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type {
  NativeChatBlock,
  NativeChatTextBlock
} from '../../../shared/native-chat/native-chat-types'
import type { HydratedContinuationEntry } from './journal-sql-continuation-hydrate'

function excerptText(text: string, allowance: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= allowance) {
    return text
  }
  const half = Math.max(8, Math.floor(allowance / 2))
  return `${buf.subarray(0, half).toString('utf8')}\n…\n${buf.subarray(-half).toString('utf8')}`
}

function isNonEmptyTextBlock(block: NativeChatBlock): block is NativeChatTextBlock {
  return block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0
}

function clipTextBlockToBytes(
  block: NativeChatTextBlock,
  targetBlockBytes: number
): { block: NativeChatTextBlock; bytes: number } | null {
  const emptyBytes = Buffer.byteLength(JSON.stringify({ ...block, text: '' }), 'utf8')
  if (targetBlockBytes <= emptyBytes) {
    return null
  }
  let allowance = Math.max(16, targetBlockBytes - emptyBytes)
  let candidate: NativeChatTextBlock = { ...block, text: excerptText(block.text, allowance) }
  let candidateBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
  // Account for JSON escape expansion (e.g. NUL or control chars expanding up to 6x in JSON).
  while (candidateBytes > targetBlockBytes && allowance > 16) {
    const scaled = Math.floor(
      (allowance * Math.max(1, targetBlockBytes - emptyBytes)) / candidateBytes
    )
    const nextAllowance = Math.max(16, Math.min(allowance - 1, scaled))
    if (nextAllowance >= allowance) {
      break
    }
    allowance = nextAllowance
    candidate = { ...block, text: excerptText(block.text, allowance) }
    candidateBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
  }
  if (candidateBytes <= targetBlockBytes) {
    return { block: candidate, bytes: candidateBytes }
  }
  return null
}

function fitOversizedMessageToBudget(item: AgentJournalRenderItem, maxBytes: number): boolean {
  if (item.body.kind !== 'message' || item.body.blocks.length === 0) {
    return false
  }
  if (Buffer.byteLength(JSON.stringify(item), 'utf8') <= maxBytes) {
    return false
  }
  const shellBytes = Buffer.byteLength(
    JSON.stringify({ ...item, body: { ...item.body, blocks: [] } }),
    'utf8'
  )
  const proseBlocks: { index: number; block: NativeChatTextBlock }[] = []
  const otherBlocks: { index: number; block: NativeChatBlock }[] = []
  for (let index = 0; index < item.body.blocks.length; index++) {
    const block = item.body.blocks[index]!
    if (isNonEmptyTextBlock(block)) {
      proseBlocks.push({ index, block })
    } else {
      otherBlocks.push({ index, block })
    }
  }
  const selected: { index: number; block: NativeChatBlock }[] = []
  let used = shellBytes
  // Allocate budget to non-empty prose blocks first so media/non-prose never starves assistant text.
  for (const { index, block } of proseBlocks) {
    const comma = selected.length === 0 ? 0 : 1
    const blockBytes = Buffer.byteLength(JSON.stringify(block), 'utf8')
    if (used + blockBytes + comma <= maxBytes) {
      selected.push({ index, block })
      used += blockBytes + comma
      continue
    }
    const targetBlockBytes = Math.max(0, maxBytes - used - comma)
    const clipped = clipTextBlockToBytes(block, targetBlockBytes)
    if (clipped) {
      selected.push({ index, block: clipped.block })
      used += clipped.bytes + comma
    }
    break
  }
  for (const { index, block } of otherBlocks) {
    const comma = selected.length === 0 ? 0 : 1
    const blockBytes = Buffer.byteLength(JSON.stringify(block), 'utf8')
    if (used + blockBytes + comma <= maxBytes) {
      selected.push({ index, block })
      used += blockBytes + comma
    }
  }
  selected.sort((a, b) => a.index - b.index)
  item.body = { ...item.body, blocks: selected.map((entry) => entry.block) }
  return true
}

function fitOversizedToolCallToBudget(item: AgentJournalRenderItem, maxBytes: number): boolean {
  if (item.body.kind !== 'tool-call') {
    return false
  }
  const serializedInput =
    typeof item.body.input === 'string' ? item.body.input : JSON.stringify(item.body.input ?? '')
  const shellBytes = Buffer.byteLength(
    JSON.stringify({ ...item, body: { ...item.body, input: '', output: undefined } }),
    'utf8'
  )
  let changed = false
  if (item.body.output) {
    const outputBytes = Buffer.byteLength(item.body.output.head, 'utf8')
    const outputLimit = Math.max(256, Math.floor((maxBytes - shellBytes) / 2) - 128)
    if (outputBytes > outputLimit) {
      item.body = {
        ...item.body,
        output: { ...item.body.output, head: excerptText(item.body.output.head, outputLimit) }
      }
      changed = true
    }
  }
  const emptyInputBytes = Buffer.byteLength(
    JSON.stringify({ ...item, body: { ...item.body, input: '' } }),
    'utf8'
  )
  const remaining = Math.max(256, maxBytes - emptyInputBytes - 64)
  if (Buffer.byteLength(serializedInput, 'utf8') > remaining) {
    item.body = { ...item.body, input: excerptText(serializedInput, remaining) }
    changed = true
  }
  return changed
}

function fitOversizedGenericItemToBudget(item: AgentJournalRenderItem, maxBytes: number): boolean {
  const allowance = Math.max(256, maxBytes - 512)
  const { body } = item
  if (body.kind === 'diff' && Buffer.byteLength(body.patch.head, 'utf8') > allowance) {
    item.body = { ...body, patch: { ...body.patch, head: excerptText(body.patch.head, allowance) } }
    return true
  }
  if (
    body.kind === 'status' &&
    body.failure === undefined &&
    Buffer.byteLength(body.text, 'utf8') > allowance
  ) {
    item.body = { ...body, text: excerptText(body.text, allowance) }
    return true
  }
  if (
    body.kind === 'approval' &&
    body.detail !== null &&
    Buffer.byteLength(body.detail, 'utf8') > allowance
  ) {
    item.body = { ...body, detail: excerptText(body.detail, allowance) }
    return true
  }
  if (body.kind === 'question' && Buffer.byteLength(body.question, 'utf8') > allowance) {
    item.body = { ...body, question: excerptText(body.question, allowance) }
    return true
  }
  return false
}

export function fitOversizedItemToBudget(item: AgentJournalRenderItem, maxBytes: number): boolean {
  if (maxBytes <= 0) {
    return false
  }
  if (item.body.kind === 'message') {
    return fitOversizedMessageToBudget(item, maxBytes)
  }
  if (item.body.kind === 'tool-call') {
    return fitOversizedToolCallToBudget(item, maxBytes)
  }
  return fitOversizedGenericItemToBudget(item, maxBytes)
}

/** Reclaims older retained tail messages or trims edges to admit a prioritized missing-role entry; rolls back on failure. */
export function admitPrioritizedFallbackEntry(
  keptTailConversation: HydratedContinuationEntry[],
  fallbackEntries: HydratedContinuationEntry[],
  hydrated: HydratedContinuationEntry,
  usedBytes: number,
  maxReplyBytes: number
): number {
  const savedTail = keptTailConversation.map((entry) => ({ ...entry }))
  const savedUsedBytes = usedBytes
  const savedFallbackFirst = fallbackEntries[0] ? { ...fallbackEntries[0] } : undefined
  const framingBytes = () => (keptTailConversation.length + fallbackEntries.length === 0 ? 2 : 1)
  while (
    keptTailConversation.length > 1 &&
    usedBytes + hydrated.bytes + framingBytes() > maxReplyBytes
  ) {
    const evicted = keptTailConversation.pop()!
    usedBytes -= evicted.bytes + 1
  }
  if (usedBytes + hydrated.bytes + framingBytes() > maxReplyBytes) {
    const halfBudget = Math.floor(maxReplyBytes / 2)
    const singleRetained =
      keptTailConversation.length === 1
        ? keptTailConversation[0]
        : keptTailConversation.length === 0 && fallbackEntries.length === 1
          ? fallbackEntries[0]
          : undefined
    if (singleRetained && singleRetained.bytes + 2 > halfBudget) {
      const cloned: AgentJournalRenderItem = { ...singleRetained.item }
      if (fitOversizedItemToBudget(cloned, Math.max(0, halfBudget - 2))) {
        const nextBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8')
        usedBytes += nextBytes - singleRetained.bytes
        singleRetained.item = cloned
        singleRetained.bytes = nextBytes
      }
    }
    const allowance = maxReplyBytes - usedBytes - framingBytes()
    if (allowance > 0 && hydrated.bytes > allowance) {
      if (fitOversizedItemToBudget(hydrated.item, allowance)) {
        hydrated.bytes = Buffer.byteLength(JSON.stringify(hydrated.item), 'utf8')
      }
    }
  }
  const needed = hydrated.bytes + framingBytes()
  if (
    usedBytes + needed <= maxReplyBytes ||
    (keptTailConversation.length === 0 && fallbackEntries.length === 0)
  ) {
    fallbackEntries.push(hydrated)
    return usedBytes + needed
  }
  keptTailConversation.length = 0
  keptTailConversation.push(...savedTail)
  if (savedFallbackFirst && fallbackEntries[0]) {
    fallbackEntries[0] = savedFallbackFirst
  }
  return savedUsedBytes
}

/** Reuses a tail-hydrated entry in memory against a remaining budget without re-reading SQLite. */
export function admitCachedContinuationEntry(
  cached: HydratedContinuationEntry,
  budget: { remainingBytes: number } | undefined,
  retainedCount: number
): { entry?: HydratedContinuationEntry; budgeted: boolean } {
  const entry: HydratedContinuationEntry = { ...cached, item: { ...cached.item } }
  if (budget) {
    const framingBytes = retainedCount === 0 ? 2 : 1
    if (
      retainedCount === 0 &&
      entry.bytes + framingBytes > budget.remainingBytes &&
      fitOversizedItemToBudget(entry.item, Math.max(0, budget.remainingBytes - framingBytes))
    ) {
      entry.bytes = Buffer.byteLength(JSON.stringify(entry.item), 'utf8')
    }
    const needed = entry.bytes + framingBytes
    if (retainedCount > 0 && budget.remainingBytes < needed) {
      return { budgeted: true }
    }
    budget.remainingBytes -= needed
    if (budget.remainingBytes <= 2) {
      return { entry, budgeted: true }
    }
  }
  return { entry, budgeted: false }
}
