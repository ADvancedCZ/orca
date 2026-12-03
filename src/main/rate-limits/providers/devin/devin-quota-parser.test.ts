import { expect, it } from 'vitest'
import { parseDevinQuotaScreen } from './devin-quota-parser'

const command = '❭ /usage'
const daily = 'Daily   ■■■■■■■■■■■■■■■■■■■■  19% used · resets in 20h 46m'
const weekly = 'Weekly  ■■■■■■■■■■■■■■■■■■■■  35% used · resets in 4d 20h'

it('reads only quota windows below the echoed Devin command and the Usage heading', () => {
  const now = Date.UTC(2026, 11, 1)
  expect(
    parseDevinQuotaScreen(
      [
        'Pro · 65% remaining (resets in 4d 20h)',
        command,
        'Usage',
        `\x1b[32m${daily}\x1b[0m`,
        weekly,
        'No usage yet in this session.'
      ],
      now
    )
  ).toEqual({
    daily: {
      usedPercent: 19,
      windowMinutes: 1440,
      resetsAt: now + 74_760_000,
      resetDescription: 'resets in 20h 46m'
    },
    weekly: {
      usedPercent: 35,
      windowMinutes: 10080,
      resetsAt: now + 417_600_000,
      resetDescription: 'resets in 4d 20h'
    },
    updatedAt: now
  })
  expect(parseDevinQuotaScreen(['Usage', daily, weekly])).toBeNull()
  expect(parseDevinQuotaScreen([command, 'Usage'], now)).toBeNull()
  expect(parseDevinQuotaScreen([command, 'Usage', 'No usage yet in this session.'], now)).toEqual({
    daily: null,
    weekly: null,
    updatedAt: now
  })
  expect(
    parseDevinQuotaScreen([command, '○ /usage   Show session usage of credits / ACUs'])
  ).toBeNull()
  expect(parseDevinQuotaScreen([command, 'Usage', daily, command])).toBeNull()
  expect(parseDevinQuotaScreen([command, 'Usage', daily.replace('19%', '119%')])).toBeNull()
  expect(parseDevinQuotaScreen([command, 'Usage', 'Weekly  ■■■□  100% remaining'])).toMatchObject({
    daily: null,
    weekly: { usedPercent: 0, resetsAt: null, resetDescription: null }
  })
})
