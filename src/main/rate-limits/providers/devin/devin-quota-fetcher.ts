import type { IPty } from 'node-pty'
import type { DevinQuotaReading } from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { MANAGED_DATA_ACCOUNT_RESUME_ENV } from '../../../../shared/agent-launch/environment/managed-data-account-resume'
import { HeadlessEmulator } from '../../../daemon/emulation/headless-emulator'
import { selectedDevinQuotaAccount } from '../../../devin/devin-quota-account'
import { devinQuotaLaunchAccount } from '../../../devin/devin-quota-launch-account'
import { applyManagedDataAccountEnvironment } from '../../../managed-data-accounts/launch-environment'
import { quotaCliLaunch, runHiddenQuotaPtyProbe } from '../terminal-quota-pty-probe'
import { parseDevinQuotaScreen } from './devin-quota-parser'

function readUsageScreen(proc: IPty, signal: AbortSignal): Promise<DevinQuotaReading | null> {
  const emulator = new HeadlessEmulator({ cols: 120, rows: 30 })
  return new Promise((resolve) => {
    let closed = false
    let submitted = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let latest: DevinQuotaReading | null = null
    const finish = (): void => {
      if (closed) {
        return
      }
      closed = true
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      data.dispose()
      emulator.dispose()
      resolve(latest)
    }
    let pending = Promise.resolve()
    const data = proc.onData((chunk) => {
      pending = pending
        .then(async () => {
          if (closed) {
            return
          }
          await emulator.write(chunk)
          if (closed || emulator.isSynchronizedOutput) {
            return
          }
          const lines = emulator.getVisibleLines()
          if (!submitted) {
            if (lines.some((line) => /Ask Devin|^\s*❭\s*$/.test(line))) {
              submitted = true
              proc.write('/usage')
              timer = setTimeout(() => {
                if (!closed) {
                  proc.write('\r')
                }
              }, 200)
            }
            return
          }
          const reading = parseDevinQuotaScreen(lines)
          if (!reading) {
            return
          }
          latest = reading
          if ((reading.daily && reading.weekly) || (!reading.daily && !reading.weekly)) {
            finish()
          } else {
            clearTimeout(timer)
            timer = setTimeout(finish, 300)
          }
        })
        .catch(finish)
    })
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) {
      finish()
    }
  })
}

export async function fetchDevinQuota(signal: AbortSignal): Promise<DevinQuotaReading | null> {
  const account = selectedDevinQuotaAccount()
  if (account === undefined) {
    return null
  }
  const launch = await quotaCliLaunch('devin')
  if (!launch || signal.aborted) {
    return null
  }
  delete launch.env[MANAGED_DATA_ACCOUNT_RESUME_ENV]
  applyManagedDataAccountEnvironment(launch.env, { launchAgent: 'devin' })
  if (devinQuotaLaunchAccount(launch.env) !== account) {
    return null
  }
  const reading = await runHiddenQuotaPtyProbe({
    ...launch,
    agent: 'devin',
    signal,
    args: () => ['--process-model', 'in-process', '--respect-workspace-trust', 'false'],
    observe: (proc, _dir, lifetime) => readUsageScreen(proc, lifetime)
  })
  return selectedDevinQuotaAccount() === account ? reading : null
}
