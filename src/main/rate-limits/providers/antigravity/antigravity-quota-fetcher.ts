import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { formatAntigravityStatusLineCliEnvValue } from '../../../../shared/agent-launch/startup/antigravity-statusline-launch'
import {
  readAntigravityStatusLine,
  type AntigravityUsageReading
} from '../../../../shared/agent-usage/rate-limits/antigravity-usage'
import { agyCredentialPresence } from '../../../antigravity/agy-credential-presence'
import { discardAgyListingSession } from '../../../antigravity/agy-listing-session-discard'
import { quotaCliLaunch, runHiddenQuotaPtyProbe } from '../terminal-quota-pty-probe'

// agy gives its status-line command JSON on stdin. Keep only this temporary workspace's quota.
const STATUS_WRITER = `
const fs = require('node:fs')
const path = require('node:path')
const { cwd, product, conversation_id, email, quota } = JSON.parse(fs.readFileSync(0, 'utf8'))
if (cwd && path.relative(__dirname, cwd) === '' && product === 'antigravity' && quota) {
  fs.writeFileSync(path.join(__dirname, 'quota.json'), JSON.stringify({ product, conversation_id, email, quota }))
}
`

export async function fetchAntigravityQuota(
  signal: AbortSignal
): Promise<AntigravityUsageReading | null> {
  const launch = await quotaCliLaunch('agy')
  if (!launch || signal.aborted || (await agyCredentialPresence(launch.home)) !== 'present') {
    return null
  }
  const accountHomePath = join(launch.home, '.gemini')
  let sessionId: string | undefined
  const env = {
    ...launch.env,
    GEMINI_HOME: accountHomePath,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ELECTRON_RUN_AS_NODE: '1',
    ORCA_QUOTA_NODE: formatAntigravityStatusLineCliEnvValue(process.execPath, process.platform),
    ORCA_QUOTA_WRITER: ''
  }
  return runHiddenQuotaPtyProbe({
    agent: 'agy',
    program: launch.program,
    env,
    signal,
    args: async (dir) => {
      const writer = join(dir, 'status-line.cjs')
      env.ORCA_QUOTA_WRITER = formatAntigravityStatusLineCliEnvValue(writer, process.platform)
      const command =
        process.platform === 'win32'
          ? '%ORCA_QUOTA_NODE% %ORCA_QUOTA_WRITER%'
          : '"$ORCA_QUOTA_NODE" "$ORCA_QUOTA_WRITER"'
      const settings = join(dir, 'settings.json')
      await writeFile(writer, STATUS_WRITER)
      await writeFile(
        settings,
        JSON.stringify({
          trustedWorkspaces: [dir, dir.replaceAll('\\', '/')],
          statusLine: { type: 'command', command, stack_with_default: false }
        })
      )
      return ['--settings', settings]
    },
    observe: async (_proc, dir, lifetime) => {
      while (!lifetime.aborted) {
        const raw = await readFile(join(dir, 'quota.json'), 'utf8').catch(() => '')
        if (raw) {
          try {
            const data = JSON.parse(raw)
            if (typeof data.conversation_id === 'string') {
              sessionId = data.conversation_id
            }
            const reading = readAntigravityStatusLine(data)
            if (reading) {
              return reading
            }
          } catch {
            // The status-line writer can still be flushing.
          }
        }
        await delay(100)
      }
      return null
    },
    afterExit: async () => {
      if (sessionId) {
        await discardAgyListingSession({ sessionId, accountHomePath })
      }
    }
  })
}
