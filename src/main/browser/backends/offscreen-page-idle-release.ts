import type { BrowserWindow } from 'electron'
import { redactBrowserHistorySnapshot } from '../../../shared/browser/navigation/browser-history-redaction'
import type { AgentBrowserBridge } from '../agent-browser/agent-browser-bridge'
import type { BrowserManager } from '../guest-lifecycle/manager/browser-manager'
import {
  isOffscreenPageBeforeUnloadProtected,
  mustKeepOffscreenPage,
  type OffscreenPageIdleClock
} from './offscreen-page-idle-freeing'

export function freeIdleOffscreenPage({
  browserPageId,
  worktreeId,
  win,
  isCurrent,
  isSaved,
  browserManager,
  bridge,
  idleClock,
  onIdle,
  freedPages,
  release
}: {
  browserPageId: string
  worktreeId: string
  win: BrowserWindow
  isCurrent: () => boolean
  isSaved: ((page: { browserPageId: string; worktreeId: string }) => boolean) | undefined
  browserManager: Pick<BrowserManager, 'isAgentUsingPage' | 'getPopupPages'>
  bridge: Pick<AgentBrowserBridge, 'isRoutedPage' | 'holdsPageNetworkState'> | null
  idleClock: OffscreenPageIdleClock
  onIdle: () => void
  freedPages: Map<
    string,
    { worktreeId: string; entries: Electron.NavigationEntry[]; index: number }
  >
  release: () => Promise<void>
}): void {
  if (!isCurrent() || win.isDestroyed()) {
    return
  }
  if (!isSaved) {
    return
  }
  if (
    !isSaved({ browserPageId, worktreeId }) ||
    mustKeepOffscreenPage(browserPageId, win.webContents, { browserManager, bridge })
  ) {
    if (isOffscreenPageBeforeUnloadProtected(win.webContents)) {
      idleClock.untrack(browserPageId)
      return
    }
    idleClock.restart(browserPageId, win.webContents, onIdle)
    return
  }
  for (const [pageId, page] of freedPages) {
    if (!isSaved({ browserPageId: pageId, worktreeId: page.worktreeId })) {
      freedPages.delete(pageId)
    }
  }
  const history = win.webContents.navigationHistory
  freedPages.set(browserPageId, {
    worktreeId,
    entries: redactBrowserHistorySnapshot(history.getAllEntries()),
    index: history.getActiveIndex()
  })
  void release()
}
