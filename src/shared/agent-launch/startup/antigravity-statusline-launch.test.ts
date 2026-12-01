import { describe, expect, it } from 'vitest'
import {
  antigravitySettingsHasStatusLine,
  buildAntigravityStatusLineSettingsJson,
  formatAntigravityStatusLineCliEnvValue,
  inspectAntigravityStatusLineLaunch,
  withAntigravitySettingsFile
} from './antigravity-statusline-launch'

describe('antigravity statusLine launch command splicing', () => {
  it('splices --settings right after agy with shell-safe quoting across shells and spaced paths', () => {
    const winPath =
      'C:\\Users\\Turing Boat\\AppData\\Roaming\\orca\\antigravity\\statusline-settings.json'
    expect(withAntigravitySettingsFile('agy --mode auto', winPath, 'powershell')).toBe(
      `agy --settings '${winPath}' --mode auto`
    )
    expect(withAntigravitySettingsFile('agy --mode auto', winPath, 'cmd')).toBe(
      `agy --settings "${winPath}" --mode auto`
    )
    expect(
      withAntigravitySettingsFile(
        'FOO=1 agy --model gemini-3.1-pro -- -p "hello"',
        '/Users/me/Library/Application Support/orca/antigravity/statusline-settings.json',
        'posix'
      )
    ).toBe(
      'FOO=1 agy --settings \'/Users/me/Library/Application Support/orca/antigravity/statusline-settings.json\' --model gemini-3.1-pro -- -p "hello"'
    )
  })

  it('skips non-interactive subcommands, explicit --settings, and wrappers while reading --gemini-dir', () => {
    expect(inspectAntigravityStatusLineLaunch('agy --mode auto', 'powershell')).toEqual({
      executable: 'agy',
      geminiDir: null
    })
    expect(
      inspectAntigravityStatusLineLaunch('agy --gemini-dir /tmp/g --model pro', 'posix')
    ).toEqual({
      executable: 'agy',
      geminiDir: '/tmp/g'
    })
    expect(inspectAntigravityStatusLineLaunch('agy --settings /tmp/s.json', 'posix')).toBeNull()
    expect(inspectAntigravityStatusLineLaunch('agy --settings=/tmp/s.json', 'posix')).toBeNull()
    expect(inspectAntigravityStatusLineLaunch('agy acp', 'posix')).toBeNull()
    expect(inspectAntigravityStatusLineLaunch('agy mcp list', 'posix')).toBeNull()
    expect(inspectAntigravityStatusLineLaunch('agy --help', 'posix')).toBeNull()
    expect(inspectAntigravityStatusLineLaunch('wrapper agy', 'posix')).toBeNull()
  })

  it('builds platform-specific env-expanded statusLine commands and fails closed on user settings', () => {
    expect(JSON.parse(buildAntigravityStatusLineSettingsJson('win32'))).toEqual({
      statusLine: {
        type: 'command',
        command: '%ORCA_ANTIGRAVITY_STATUSLINE_CLI% antigravity-statusline',
        stack_with_default: true
      }
    })
    expect(
      formatAntigravityStatusLineCliEnvValue(
        'C:\\Users\\Turing Boat\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe',
        'win32'
      )
    ).toBe('"C:\\Users\\Turing Boat\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe"')
    expect(JSON.parse(buildAntigravityStatusLineSettingsJson('darwin'))).toEqual({
      statusLine: {
        type: 'command',
        command: '"$ORCA_ANTIGRAVITY_STATUSLINE_CLI" antigravity-statusline',
        stack_with_default: true
      }
    })
    expect(formatAntigravityStatusLineCliEnvValue('/Applications/Orca.app/orca', 'darwin')).toBe(
      '/Applications/Orca.app/orca'
    )
    expect(antigravitySettingsHasStatusLine('{"trustedWorkspaces":["/repo"]}')).toBe(false)
    expect(antigravitySettingsHasStatusLine('{"statusLine":null}')).toBe(false)
    expect(
      antigravitySettingsHasStatusLine('{"statusLine":{"type":"command","command":"x"}}')
    ).toBe(true)
    expect(antigravitySettingsHasStatusLine('{invalid json')).toBe(true)
  })
})
