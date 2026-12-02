import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type { NativeChatBlock } from '../../../shared/native-chat/native-chat-types'
import type { JournalContinuedPayload } from './journal-reads'
export { fitOversizedItemToBudget } from './journal-sql-continuation-budget-fit'

// Rows under this size carry their whole text; a larger tool output or patch streams in byte chunks.
export const CONTINUED_ROW_BYTES = 64 * 1024
export const CONTINUED_TEXT_BYTES = 32 * 1024
// Byte slices pass NUL; a character cut at either edge only blurs the summary's excerpt.
export const EXCERPT_BYTES = 8 * 1024

const EXPORT_CONTINUED_BRANCHES = (['output', 'patch'] as const)
  .map(
    (field) => `WHEN octet_length(${field})>${CONTINUED_TEXT_BYTES}
      THEN json_set(p,'$.body.${field}.head',
        CAST(substr(CAST(${field} AS BLOB),1,${EXCERPT_BYTES}) AS TEXT)||char(10)||'…'||char(10)||
          CAST(substr(CAST(${field} AS BLOB),-${EXCERPT_BYTES}) AS TEXT),
        '$.body.${field}.continued',octet_length(${field}))`
  )
  .join(' ')

const CLIP_TOOL_INPUT = `WHEN json_extract(p,'$.body.kind')='tool-call'
    AND octet_length(json_extract(p,'$.body.input'))>${CONTINUED_TEXT_BYTES}
  THEN json_set(p,'$.body.input',
    CAST(substr(CAST(json_extract(p,'$.body.input') AS BLOB),1,${EXCERPT_BYTES}) AS TEXT)||char(10)||'…'||char(10)||
      CAST(substr(CAST(json_extract(p,'$.body.input') AS BLOB),-${EXCERPT_BYTES}) AS TEXT))`

const BOUNDED_MESSAGE_BLOCK_BYTES = EXCERPT_BYTES * 2
const COMPACT_IMAGE_REF_MAX_URL_CHARS = 2048
const COMPACT_IMAGE_REF_MAX_BLOCK_BYTES = 4096

const CLIP_MESSAGE_BLOCKS = `WHEN json_extract(p,'$.body.kind')='message'
    AND json_type(p,'$.body.blocks')='array'
    AND EXISTS(SELECT 1 FROM json_each(p,'$.body.blocks')
      WHERE json_type(value,'$.text')='text' AND octet_length(json_extract(value,'$.text'))>${CONTINUED_TEXT_BYTES})
  THEN (SELECT json_set(p,'$.body.blocks',coalesce(json_group_array(json(block)),json('[]')))
    FROM (SELECT CASE
      WHEN json_type(value,'$.text')='text' AND octet_length(json_extract(value,'$.text'))>${CONTINUED_TEXT_BYTES}
      THEN json_set(value,'$.text',
        CAST(substr(CAST(json_extract(value,'$.text') AS BLOB),1,${EXCERPT_BYTES}) AS TEXT)||char(10)||'…'||char(10)||
          CAST(substr(CAST(json_extract(value,'$.text') AS BLOB),-${EXCERPT_BYTES}) AS TEXT))
      ELSE json(value)
    END AS block
    FROM json_each(p,'$.body.blocks')
    ORDER BY CAST(key AS INTEGER)))`

const MEANINGFUL_TEXT_PREDICATE = `json_extract(value,'$.type')='text'
  AND json_type(value,'$.text')='text'
  AND trim(COALESCE(json_extract(value,'$.text'),''),char(9,10,13,32))!=''`

const COMPACT_IMAGE_REF_PREDICATE = `json_extract(value,'$.type')='image-ref'
  AND json_type(value,'$.url')='text'
  AND trim(COALESCE(json_extract(value,'$.url'),''),char(9,10,13,32))!=''
  AND lower(json_extract(value,'$.url')) NOT LIKE 'data:%'
  AND length(json_extract(value,'$.url'))<=${COMPACT_IMAGE_REF_MAX_URL_CHARS}
  AND length(value)<=${COMPACT_IMAGE_REF_MAX_BLOCK_BYTES}
  AND octet_length(value)<=${COMPACT_IMAGE_REF_MAX_BLOCK_BYTES}`

const CLIPPED_TEXT_BLOCK_SQL = `CASE
  WHEN octet_length(json_extract(value,'$.text'))>${BOUNDED_MESSAGE_BLOCK_BYTES}
  THEN json_set(value,'$.text',
    CAST(substr(CAST(json_extract(value,'$.text') AS BLOB),1,${EXCERPT_BYTES}) AS TEXT)||char(10)||'…'||char(10)||
      CAST(substr(CAST(json_extract(value,'$.text') AS BLOB),-${EXCERPT_BYTES}) AS TEXT))
  ELSE json(value)
END`

const TAGGED_TEXT_BLOCK_SQL = `CASE WHEN ${MEANINGFUL_TEXT_PREDICATE}
  THEN printf('%010d:',CAST(key AS INTEGER))||(${CLIPPED_TEXT_BLOCK_SQL}) END`

const TAGGED_IMAGE_REF_BLOCK_SQL = `CASE WHEN ${COMPACT_IMAGE_REF_PREDICATE}
  THEN printf('%010d:',CAST(key AS INTEGER))||json(value) END`

// Single-pass min/max aggregate projection over json_each (zero window functions, zero ORDER BY, zero temp B-tree).
const CLIP_HANDOFF_MESSAGE_BLOCKS = `WHEN json_extract(p,'$.body.kind')='message'
    AND json_type(p,'$.body.blocks')='array'
  THEN (SELECT json_set(p,'$.body.blocks',
    json_array(
      min(${TAGGED_TEXT_BLOCK_SQL}),
      max(${TAGGED_TEXT_BLOCK_SQL}),
      min(${TAGGED_IMAGE_REF_BLOCK_SQL}),
      max(${TAGGED_IMAGE_REF_BLOCK_SQL})
    ))
    FROM json_each(p,'$.body.blocks'))`

/**
 * Built in SQLite, so neither the reader nor main holds a large text: a continued field keeps only
 * its start and end as an excerpt for the short hand-off summary, and is marked continued. The
 * subquery isn't flattened, so each text is extracted once.
 */
const exportPayloadSql = (mode: 'full' | 'bounded' | 'handoff'): string =>
  `CASE WHEN octet_length(payload_json)<=${CONTINUED_ROW_BYTES} THEN payload_json
  ELSE ${
    mode === 'full'
      ? `(SELECT CASE ${EXPORT_CONTINUED_BRANCHES} ELSE p END
          FROM (SELECT payload_json AS p,
            json_extract(payload_json,'$.body.output.head') AS output,
            json_extract(payload_json,'$.body.patch.head') AS patch LIMIT 1))`
      : `(SELECT CASE ${CLIP_TOOL_INPUT} ${mode === 'handoff' ? CLIP_HANDOFF_MESSAGE_BLOCKS : CLIP_MESSAGE_BLOCKS} ELSE p END
          FROM (SELECT CASE ${EXPORT_CONTINUED_BRANCHES} ELSE p END AS p
            FROM (SELECT payload_json AS p,
              json_extract(payload_json,'$.body.output.head') AS output,
              json_extract(payload_json,'$.body.patch.head') AS patch LIMIT 1) LIMIT 1))`
  } END`

export const EXPORT_PAYLOAD = exportPayloadSql('full')
export const EXPORT_BOUNDED_PAYLOAD = exportPayloadSql('bounded')
export const EXPORT_HANDOFF_PAYLOAD = exportPayloadSql('handoff')
export const ITEM_CLIPPED_SQL = `CASE WHEN octet_length(payload_json)>${CONTINUED_ROW_BYTES}
  AND (
    (json_extract(payload_json,'$.body.kind')='tool-call'
      AND octet_length(json_extract(payload_json,'$.body.input'))>${CONTINUED_TEXT_BYTES})
    OR (json_extract(payload_json,'$.body.kind')='message'
      AND json_type(payload_json,'$.body.blocks')='array'
      AND EXISTS(SELECT 1 FROM json_each(payload_json,'$.body.blocks')
        WHERE json_type(value,'$.text')='text' AND octet_length(json_extract(value,'$.text'))>${CONTINUED_TEXT_BYTES}))
  )
  THEN 1 ELSE 0 END`
export const ITEM_HANDOFF_CLIPPED_SQL = `CASE WHEN octet_length(payload_json)>${CONTINUED_ROW_BYTES}
  AND (
    (json_extract(payload_json,'$.body.kind')='tool-call'
      AND octet_length(json_extract(payload_json,'$.body.input'))>${CONTINUED_TEXT_BYTES})
    OR (json_extract(payload_json,'$.body.kind')='message'
      AND json_type(payload_json,'$.body.blocks')='array')
  )
  THEN 1 ELSE 0 END`

export function continuationProjectionSql(
  bounded: boolean,
  handoff: boolean
): { payloadSql: string; clippedSql: string } {
  if (!bounded) {
    return { payloadSql: EXPORT_PAYLOAD, clippedSql: '0' }
  }
  return handoff
    ? { payloadSql: EXPORT_HANDOFF_PAYLOAD, clippedSql: ITEM_HANDOFF_CLIPPED_SQL }
    : { payloadSql: EXPORT_BOUNDED_PAYLOAD, clippedSql: ITEM_CLIPPED_SQL }
}

const TAGGED_BLOCK_PREFIX_RE = /^(\d{10}):([\s\S]*)$/

export function decodeHandoffProjectedBlocks(item: AgentJournalRenderItem): boolean {
  if (item.body.kind !== 'message' || !Array.isArray(item.body.blocks)) {
    return false
  }
  const rawBlocks = item.body.blocks as unknown[]
  const isProjected =
    rawBlocks.length === 4 &&
    rawBlocks.every((entry) => entry === null || typeof entry === 'string')
  if (!isProjected) {
    return false
  }
  const byIndex = new Map<number, NativeChatBlock>()
  for (const entry of rawBlocks) {
    if (typeof entry !== 'string') {
      continue
    }
    const match = TAGGED_BLOCK_PREFIX_RE.exec(entry)
    if (!match) {
      continue
    }
    const index = Number(match[1])
    if (byIndex.has(index)) {
      continue
    }
    const parsed = JSON.parse(match[2]) as Record<string, unknown>
    if (parsed.type === 'image-ref' && typeof parsed.url === 'string') {
      const compact: Record<string, unknown> = { type: 'image-ref', url: parsed.url }
      if (typeof parsed.alt === 'string') {
        compact.alt = parsed.alt
      }
      if (typeof parsed.mimeType === 'string') {
        compact.mimeType = parsed.mimeType
      }
      byIndex.set(index, compact as unknown as NativeChatBlock)
    } else {
      byIndex.set(index, parsed as unknown as NativeChatBlock)
    }
  }
  const blocks = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)
  item.body = { ...item.body, blocks }
  return true
}

export function continuedPayload(item: AgentJournalRenderItem, field: 'output' | 'patch') {
  const { body } = item
  return field === 'patch'
    ? body.kind === 'diff'
      ? body.patch
      : undefined
    : body.kind === 'tool-call'
      ? body.output
      : undefined
}

/** A text restored from its row's blob is cut as EXPORT_PAYLOAD cuts an inline one. */
export function cutStoredContinuedField(
  item: AgentJournalRenderItem,
  /** The restored row's UTF-8 JSON, which is what octet_length measures for an inline row. */
  restoredBytes: number | null
): Pick<JournalContinuedPayload, 'field' | 'bytes'> | null {
  if (restoredBytes !== null && restoredBytes <= CONTINUED_ROW_BYTES) {
    return null
  }
  const field = item.body.kind === 'diff' ? 'patch' : 'output'
  const payload = continuedPayload(item, field)
  if (!payload) {
    return null
  }
  const text = Buffer.from(payload.head, 'utf8')
  // A marker from before recorded lengths is measured on the restored item.
  if (
    text.length <= CONTINUED_TEXT_BYTES ||
    (restoredBytes === null &&
      Buffer.byteLength(JSON.stringify(item), 'utf8') <= CONTINUED_ROW_BYTES)
  ) {
    return null
  }
  payload.head = `${text.subarray(0, EXCERPT_BYTES).toString('utf8')}\n…\n${text.subarray(-EXCERPT_BYTES).toString('utf8')}`
  return { field, bytes: text.length }
}

export function takeContinuedField(
  item: AgentJournalRenderItem
): Pick<JournalContinuedPayload, 'field' | 'bytes'> | null {
  const { body } = item
  const payload = body.kind === 'tool-call' ? body.output : body.kind === 'diff' ? body.patch : null
  if (!payload || !('continued' in payload)) {
    return null
  }
  const bytes = Number(payload.continued)
  delete payload.continued
  return { field: body.kind === 'diff' ? 'patch' : 'output', bytes }
}
