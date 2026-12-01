import { afterEach, expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { migrateJournalDomainSchema } from './database/journal-domain-migrations'
import { readJournalSqlInput } from './journal-sql-input-reads'
import { JournalSqlScope } from './journal-sql-scope'

const SESSION = 'perf-tag-session'
const EPOCH = 'epoch-1'
const FINGERPRINT = 'fp-continue-body'

let db: Database.Database | undefined

afterEach(() => {
  db?.close()
  db = undefined
})

function seedSameFingerprintSubmissions(database: Database.Database, count: number): void {
  database.exec('BEGIN')
  try {
    const insert = database.prepare(
      `INSERT INTO journal_submission_attempts(
        session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
        ordinal, submitted_at, fingerprint, dispatch_state, payload_json
      ) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, 'accepted', '{}')`
    )
    for (let i = 0; i < count; i++) {
      const tag = i.toString(16).padStart(16, '0')
      const ts = 1_700_000_000_000 + i
      const messageId = `${ts.toString()}-${tag}${'a'.repeat(16)}`
      insert.run(SESSION, EPOCH, messageId, i + 1, `orca:${messageId}`, i, ts, FINGERPRINT)
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

it('uses the journal_submission_tag index and keeps submission-with-tag O(log J) across 10x same-fingerprint history', () => {
  for (const count of [100, 1_000]) {
    db?.close()
    const database = new Database(':memory:')
    db = database
    migrateJournalDomainSchema(database)
    seedSameFingerprintSubmissions(database, count)

    const plan = database
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT message_id FROM journal_submission_attempts
         WHERE session_id=? AND epoch=? AND current=1 AND dispatch_state<>'rejected'
           AND fingerprint=? AND substr(message_id, 15, 16)=?
         LIMIT 1`
      )
      .all(SESSION, EPOCH, FINGERPRINT, 'ffffffffffffffff')
      .map((row) => String((row as { detail?: unknown }).detail ?? ''))
      .join('\n')
    expect(plan).toContain('USING INDEX journal_submission_tag')

    const missScope = new JournalSqlScope(database, SESSION, EPOCH)
    const miss = readJournalSqlInput(missScope, {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: 'ffffffffffffffff'
    })
    expect(miss).toEqual({ kind: 'submission-with-tag', messageId: null })
    expect(missScope.work.rows).toBe(0)

    const targetTag = (count - 1).toString(16).padStart(16, '0')
    const hitScope = new JournalSqlScope(database, SESSION, EPOCH)
    const hit = readJournalSqlInput(hitScope, {
      kind: 'submission-with-tag',
      fingerprint: FINGERPRINT,
      tag: targetTag
    })
    expect(hit).toEqual({
      kind: 'submission-with-tag',
      messageId: expect.stringMatching(new RegExp(`^\\d{13}-${targetTag}[0-9a-f]{16}$`))
    })
    expect(hitScope.work.rows).toBe(1)
  }
})
