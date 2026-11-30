import type { WebContents } from 'electron'
import { BROWSER_GUEST_PROTECTION_REPORT } from '../../../shared/browser/guest-lifecycle/browser-guest-discard-protection'

export function resumeOffscreenIdleClockOnProtectionReport(
  contents: WebContents,
  resume: () => void,
  isCurrent: () => boolean
): void {
  const report = (_event: Electron.Event, channel: string): void => {
    if (channel === BROWSER_GUEST_PROTECTION_REPORT && isCurrent()) {
      resume()
    }
  }
  contents.on('ipc-message', report)
  contents.once('destroyed', () => contents.off('ipc-message', report))
}
