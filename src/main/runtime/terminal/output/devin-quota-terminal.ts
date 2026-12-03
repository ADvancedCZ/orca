import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import type { DevinQuotaReading } from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { recognizeAgentProcess } from '../../../../shared/agent-status/process/agent-process-recognition'
import type { HeadlessEmulator } from '../../../daemon/emulation/headless-emulator'
import { selectedDevinQuotaAccount } from '../../../devin/devin-quota-account'
import { parseDevinQuotaScreen } from '../../../rate-limits/providers/devin/devin-quota-parser'
import {
  BRACKETED_PASTE_START,
  BRACKETED_PASTE_END
} from '../../../../shared/terminal/input/terminal-bracketed-paste-text'

const COMMAND = '/usage'

type QuotaRequest = {
  at: number
  painted: boolean
  pending: boolean
  latest?: DevinQuotaReading
  signature?: string
}

/** Only an accepted, explicit /usage command arms a live screen read for this launch. */
export class DevinQuotaTerminal {
  private matched = 0
  private request?: QuotaRequest

  constructor(
    readonly incarnationId: string,
    readonly account: string | null
  ) {}

  input(data: string): void {
    if (data.length > 32) {
      this.matched = -1
      this.request = undefined
      return
    }
    const text = data.replace(BRACKETED_PASTE_START, '').replace(BRACKETED_PASTE_END, '')
    for (const char of text) {
      if (char === '\r' || char === '\n') {
        if (this.matched === COMMAND.length) {
          this.request = { at: Date.now(), pending: false, painted: false }
        }
        this.matched = 0
      } else if (char === '\x03' || char === '\x15') {
        this.matched = 0
        this.request = undefined
      } else {
        this.request = undefined
        this.matched = COMMAND[this.matched] === char ? this.matched + 1 : -1
      }
    }
  }

  observe(
    emulator: HeadlessEmulator,
    chunk: string,
    observedAt: number,
    foreground: () => Promise<string | null>,
    publish: (reading: DevinQuotaReading) => void
  ): void {
    const request = this.request
    if (!request || observedAt < request.at || observedAt - request.at > 30_000) {
      return
    }
    request.painted ||= /Daily|Weekly|%|resets|No usage|session\./.test(chunk)
    if (!request.painted || emulator.isSynchronizedOutput) {
      return
    }
    const reading = parseDevinQuotaScreen(
      emulator.getVisibleLines(),
      request.latest?.updatedAt ?? observedAt
    )
    if (!reading) {
      return
    }
    request.latest = reading
    const signature = (value: DevinQuotaReading) => JSON.stringify([value.daily, value.weekly])
    if (request.pending || signature(reading) === request.signature) {
      return
    }
    request.pending = true
    void foreground()
      .then((name) => {
        if (
          this.request !== request ||
          recognizeAgentProcess(name)?.agent !== 'devin' ||
          selectedDevinQuotaAccount() !== this.account
        ) {
          return
        }
        const latest = request.latest ?? reading
        request.signature = signature(latest)
        if (latest.daily && latest.weekly) {
          this.request = undefined
        }
        publish(latest)
      })
      .catch(() => {})
      .finally(() => {
        request.pending = false
      })
  }
}

export function observeLiveDevinQuota(
  pty: RuntimePtyWorktreeRecord,
  emulator: HeadlessEmulator,
  chunk: string,
  observedAt: number,
  foreground: () => Promise<string | null>,
  isCurrent: () => boolean,
  publish: (reading: DevinQuotaReading) => void
): void {
  const launch = pty.devinQuotaLaunch
  if (launch && pty.incarnationId === launch.incarnationId) {
    launch.observe(emulator, chunk, observedAt, foreground, (reading) => {
      if (
        pty.connected &&
        pty.incarnationId === launch.incarnationId &&
        pty.devinQuotaLaunch === launch &&
        isCurrent()
      ) {
        publish(reading)
      }
    })
  }
}
