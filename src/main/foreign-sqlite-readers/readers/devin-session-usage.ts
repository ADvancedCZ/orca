import type { DevinUsageReading } from '../../../shared/agent-usage/rate-limits/devin-usage'
import { readOpenCodeDatabase } from '../../ai-vault/scanners/opencode/sqlite/session-scanner-opencode-sqlite-open'
import { columnExists } from '../../opencode-usage/schema-helpers'
import { parseDevinUsageReading } from '../devin-usage-result'

export function readDevinSessionUsage(dbPath: string): DevinUsageReading | undefined {
  return readOpenCodeDatabase({
    dbPath,
    read: (db) => {
      if (!columnExists(db, 'sessions', 'metadata')) {
        return undefined
      }
      const visibleSessions = columnExists(db, 'sessions', 'hidden') ? 'AND NOT hidden' : ''
      const row = db
        .prepare(`
        WITH costs AS (
          SELECT
            CASE WHEN json_type(metadata, '$.total_credit_cost') IN ('integer', 'real')
              THEN json_extract(metadata, '$.total_credit_cost') END AS credit_cost,
            CASE WHEN json_type(metadata, '$.total_acu_cost') IN ('integer', 'real')
              THEN json_extract(metadata, '$.total_acu_cost') END AS acu_cost
          FROM sessions
          WHERE json_valid(metadata) ${visibleSessions}
        )
        SELECT count(*) AS sessionCount,
          sum(CASE WHEN credit_cost >= 0 THEN credit_cost END) AS credits,
          sum(CASE WHEN acu_cost >= 0 THEN acu_cost END) AS acus
        FROM costs WHERE credit_cost >= 0 OR acu_cost >= 0
      `)
        .get()
      return parseDevinUsageReading({ ...row, updatedAt: Date.now() }) ?? undefined
    }
  })
}
