import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { readDevinSessionUsage } from './devin-session-usage'

it('keeps credits and ACUs separate and counts only visible sessions with a measurement', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-devin-usage-'))
  const path = join(root, 'sessions.db')
  const db = new SyncDatabase(path)
  try {
    db.exec('CREATE TABLE sessions (hidden INTEGER, metadata TEXT)')
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?)')
    insert.run(0, '{"total_credit_cost":0}')
    insert.run(0, '{}')
    expect(readDevinSessionUsage(path)).toMatchObject({ sessionCount: 1, credits: 0, acus: null })
    insert.run(0, '{"total_credit_cost":4.5}')
    insert.run(0, '{"total_acu_cost":0.25}')
    insert.run(0, '{"total_acu_cost":true}')
    insert.run(0, 'not JSON')
    insert.run(1, '{"total_credit_cost":999}')
    expect(readDevinSessionUsage(path)).toMatchObject({ sessionCount: 3, credits: 4.5, acus: 0.25 })
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
