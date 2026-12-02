import type Database from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalSubmissionKey } from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import type { JournalContinuationBoundary, JournalContinuedPayload } from './journal-reads'
import {
  EXPORT_HANDOFF_PAYLOAD,
  EXPORT_PAYLOAD,
  ITEM_HANDOFF_CLIPPED_SQL
} from './journal-sql-continuation-payload'
import {
  admitCachedContinuationEntry,
  admitPrioritizedFallbackEntry
} from './journal-sql-continuation-budget-fit'
import { EXPORT_STORED_BLOB } from './journal-stored-output-continuation'
import {
  type HydratedContinuationEntry,
  hydrateContinuationRows
} from './journal-sql-continuation-hydrate'

const INDEXED_FALLBACK_PER_ROLE_LIMIT = 16

type FallbackCandidate = {
  itemId: string
  sequence: number
  sequenceIndex: number
  ordinal: number
}

function isConversationMessage(item: AgentJournalRenderItem): boolean {
  return (
    item.body.kind === 'message' && (item.body.role === 'user' || item.body.role === 'assistant')
  )
}

function toCandidate(row: SqliteRow): FallbackCandidate {
  return {
    itemId: String(row.item_id),
    sequence: Number(row.sequence),
    sequenceIndex: Number(row.sequence_index),
    ordinal: Number(row.ordinal)
  }
}

/** O(log N) metadata-only lookup for newest user prompts + assistant prose; payloads load lazily on admission. */
function readIndexedConversationFallbackCandidates(
  db: Database.Database,
  target: { sessionId: string; epoch: string },
  clear: number,
  beforeFence: number,
  excludeItemId: string,
  seenIds: ReadonlySet<string>
): { prompts: FallbackCandidate[]; prose: FallbackCandidate[] } {
  const prompts = db
    .prepare(`SELECT item_id, sequence, sequence_index, ordinal
      FROM journal_items INDEXED BY journal_items_status_prompt
      WHERE session_id=? AND epoch=? AND hidden=0 AND prompt=1 AND sequence>? AND owner_fence<? AND item_id<>?
      ORDER BY sequence DESC, sequence_index DESC, ordinal DESC LIMIT ?`)
    .all(
      target.sessionId,
      target.epoch,
      clear,
      beforeFence,
      excludeItemId,
      INDEXED_FALLBACK_PER_ROLE_LIMIT
    )
    .map(toCandidate)
    .filter((candidate) => !seenIds.has(candidate.itemId))
  const prose = db
    .prepare(`SELECT item_id, sequence, sequence_index, ordinal
      FROM journal_items INDEXED BY journal_items_status_prose
      WHERE session_id=? AND epoch=? AND hidden=0 AND root=1
        AND message_role='assistant' AND command_entry=0 AND assistant_prose=1
        AND sequence>? AND owner_fence<? AND item_id<>?
      ORDER BY sequence DESC, sequence_index DESC, ordinal DESC LIMIT ?`)
    .all(
      target.sessionId,
      target.epoch,
      clear,
      beforeFence,
      excludeItemId,
      INDEXED_FALLBACK_PER_ROLE_LIMIT
    )
    .map(toCandidate)
    .filter((candidate) => !seenIds.has(candidate.itemId))
  return { prompts, prose }
}

function prepareFallbackRowLoader(db: Database.Database, bounded: boolean) {
  return db.prepare(`SELECT ${bounded ? EXPORT_HANDOFF_PAYLOAD : EXPORT_PAYLOAD} AS payload_json,
    ${bounded ? ITEM_HANDOFF_CLIPPED_SQL : '0'} AS clipped,
    ${EXPORT_STORED_BLOB} AS output_blob, item_owner_json, kind, message_role, sequence, sequence_index, ordinal
    FROM journal_items WHERE session_id=? AND epoch=? AND item_id=?`)
}

function hydrateFallbackCandidate(
  db: Database.Database,
  target: { sessionId: string; epoch: string },
  candidate: FallbackCandidate,
  loadRow: ReturnType<typeof prepareFallbackRowLoader>,
  rejectedTailById: ReadonlyMap<string, HydratedContinuationEntry> | undefined,
  budget: { remainingBytes: number } | undefined,
  retainedCount: number
): { entry?: HydratedContinuationEntry; budgeted: boolean } {
  const cached = rejectedTailById?.get(candidate.itemId)
  if (cached) {
    return admitCachedContinuationEntry(cached, budget, retainedCount)
  }
  const row = loadRow.get(target.sessionId, target.epoch, candidate.itemId)
  if (!row) {
    return { budgeted: false }
  }
  let entry: HydratedContinuationEntry | undefined
  const res = hydrateContinuationRows(
    db,
    [target.sessionId, target.epoch],
    [row],
    budget,
    retainedCount,
    { onItem: (hydrated) => (entry = hydrated) }
  )
  return { entry, budgeted: res.budgeted }
}

/**
 * When a truncated tail contains tool/non-conversation rows (or misses prompts/prose), pull newest
 * prompts + assistant prose via O(log N) indexes and prioritize them within maxReplyBytes.
 */
export function mergeIndexedConversationFallback(
  db: Database.Database,
  target: { sessionId: string; epoch: string },
  clear: number,
  boundary: JournalContinuationBoundary,
  tailEntries: readonly HydratedContinuationEntry[],
  bounded: boolean,
  rejectedTailById?: ReadonlyMap<string, HydratedContinuationEntry>
): { items: AgentJournalRenderItem[]; continued: JournalContinuedPayload[] } | null {
  const hasTailUserPrompt = tailEntries.some(
    ({ item }) => item.body.kind === 'message' && item.body.role === 'user'
  )
  const hasTailAssistantProse = tailEntries.some(
    ({ item }) => item.body.kind === 'message' && item.body.role === 'assistant'
  )
  const hasNonConversationTail = tailEntries.some(({ item }) => !isConversationMessage(item))
  if (hasTailUserPrompt && hasTailAssistantProse && !hasNonConversationTail) {
    return null
  }
  const seenIds = new Set(tailEntries.map((entry) => entry.item.itemId))
  const { prompts, prose } = readIndexedConversationFallbackCandidates(
    db,
    target,
    clear,
    boundary.beforeFence,
    agentJournalSubmissionKey(boundary.excludeSubmission),
    seenIds
  )
  if (prompts.length === 0 && prose.length === 0) {
    return null
  }
  // Guarantee newest missing user prompt and newest missing assistant prose ahead of older bulk rows.
  const prioritized: FallbackCandidate[] = []
  const prioritizedIds = new Set<string>()
  if (!hasTailUserPrompt && prompts[0]) {
    prioritized.push(prompts[0])
    prioritizedIds.add(prompts[0].itemId)
  }
  if (!hasTailAssistantProse && prose[0]) {
    prioritized.push(prose[0])
    prioritizedIds.add(prose[0].itemId)
  }
  const remaining = [...prompts, ...prose]
    .filter((candidate) => !prioritizedIds.has(candidate.itemId))
    .sort(
      (a, b) =>
        b.sequence - a.sequence || b.sequenceIndex - a.sequenceIndex || b.ordinal - a.ordinal
    )

  const keptTailConversation = tailEntries
    .filter(({ item }) => isConversationMessage(item))
    .sort(
      (a, b) =>
        b.sequence - a.sequence || b.sequenceIndex - a.sequenceIndex || b.ordinal - a.ordinal
    )
  const tailOther = tailEntries.filter(({ item }) => !isConversationMessage(item))
  const fallbackEntries: HydratedContinuationEntry[] = []
  let usedBytes = keptTailConversation.reduce(
    (sum, entry, index) => sum + entry.bytes + (index === 0 ? 2 : 1),
    0
  )

  const loadRow = prepareFallbackRowLoader(db, bounded)
  if (prioritized.length > 0) {
    if (boundary.maxReplyBytes === undefined) {
      for (const candidate of prioritized) {
        const { entry } = hydrateFallbackCandidate(
          db,
          target,
          candidate,
          loadRow,
          rejectedTailById,
          undefined,
          keptTailConversation.length + fallbackEntries.length
        )
        if (entry) {
          fallbackEntries.push(entry)
        }
      }
    } else {
      const maxReplyBytes = boundary.maxReplyBytes
      for (const candidate of prioritized) {
        const { entry: hydrated } = hydrateFallbackCandidate(
          db,
          target,
          candidate,
          loadRow,
          rejectedTailById,
          { remainingBytes: maxReplyBytes },
          0
        )
        if (!hydrated) {
          continue
        }
        usedBytes = admitPrioritizedFallbackEntry(
          keptTailConversation,
          fallbackEntries,
          hydrated,
          usedBytes,
          maxReplyBytes
        )
      }
    }
  }

  const fallbackBudget =
    boundary.maxReplyBytes !== undefined
      ? { remainingBytes: Math.max(0, boundary.maxReplyBytes - usedBytes) }
      : undefined
  let retainedCount = keptTailConversation.length + fallbackEntries.length
  if (
    remaining.length > 0 &&
    (!fallbackBudget || fallbackBudget.remainingBytes > 2 || retainedCount === 0)
  ) {
    for (const candidate of remaining) {
      if (fallbackBudget && retainedCount > 0 && fallbackBudget.remainingBytes <= 2) {
        break
      }
      const res = hydrateFallbackCandidate(
        db,
        target,
        candidate,
        loadRow,
        rejectedTailById,
        fallbackBudget,
        retainedCount
      )
      if (res.entry) {
        fallbackEntries.push(res.entry)
        retainedCount++
      }
      if (res.budgeted) {
        break
      }
    }
  }
  const keptOther: HydratedContinuationEntry[] = []
  if (fallbackBudget) {
    let remainingForOther = Math.max(0, fallbackBudget.remainingBytes)
    let keptCount = keptTailConversation.length + fallbackEntries.length
    for (const entry of tailOther) {
      const needed = entry.bytes + (keptCount === 0 ? 2 : 1)
      if (needed <= remainingForOther) {
        keptOther.push(entry)
        remainingForOther -= needed
        keptCount++
      }
    }
  } else {
    keptOther.push(...tailOther)
  }
  const merged = [...keptTailConversation, ...fallbackEntries, ...keptOther].sort(
    (left, right) =>
      left.sequence - right.sequence ||
      left.sequenceIndex - right.sequenceIndex ||
      left.ordinal - right.ordinal
  )
  const items: AgentJournalRenderItem[] = []
  const continued: JournalContinuedPayload[] = []
  for (const entry of merged) {
    if (entry.continued) {
      continued.push({
        index: items.length,
        itemId: entry.item.itemId,
        revision: entry.item.revision,
        ...entry.continued
      })
    }
    items.push(entry.item)
  }
  return { items, continued }
}
