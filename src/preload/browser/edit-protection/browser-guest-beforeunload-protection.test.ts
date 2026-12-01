import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installBrowserGuestBeforeUnloadProtection } from './browser-guest-beforeunload-protection'

const originalAdd = EventTarget.prototype.addEventListener
const originalRemove = EventTarget.prototype.removeEventListener

class FakeWindow extends EventTarget {
  private _onbeforeunload: ((this: Window, ev: BeforeUnloadEvent) => unknown) | null = null

  get onbeforeunload(): ((this: Window, ev: BeforeUnloadEvent) => unknown) | null {
    return this._onbeforeunload
  }

  set onbeforeunload(value: ((this: Window, ev: BeforeUnloadEvent) => unknown) | null) {
    this._onbeforeunload = typeof value === 'function' ? value : null
  }
}

class FakeHTMLElement {}
class FakeDocument {}

let fakeWindow: FakeWindow
let reports: boolean[]

beforeEach(() => {
  fakeWindow = new FakeWindow()
  reports = []
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('HTMLElement', FakeHTMLElement)
  vi.stubGlobal('Document', FakeDocument)
})

afterEach(() => {
  EventTarget.prototype.addEventListener = originalAdd
  EventTarget.prototype.removeEventListener = originalRemove
  vi.unstubAllGlobals()
})

it('does not let a stale AbortSignal callback clear protection for a re-registered capture handler', () => {
  installBrowserGuestBeforeUnloadProtection((protectedPage) => {
    reports.push(protectedPage)
  })

  const oldController = new AbortController()
  const handler = (): void => {}

  fakeWindow.addEventListener('beforeunload', handler, {
    signal: oldController.signal,
    capture: false
  })
  fakeWindow.removeEventListener('beforeunload', handler, false)
  fakeWindow.addEventListener('beforeunload', handler, true)
  oldController.abort()

  expect(reports).toEqual([false, true, false, true])
})

it('reads options getters at most once when registering or removing a beforeunload listener', () => {
  installBrowserGuestBeforeUnloadProtection((protectedPage) => {
    reports.push(protectedPage)
  })

  const controller = new AbortController()
  const handler = (): void => {}
  let captureReads = 0
  let signalReads = 0

  const addOptions: AddEventListenerOptions = {
    get capture() {
      captureReads += 1
      return captureReads === 1
    },
    get signal() {
      signalReads += 1
      if (signalReads > 1) {
        throw new Error('signal getter read more than once')
      }
      return controller.signal
    }
  }

  expect(() => {
    fakeWindow.addEventListener('beforeunload', handler, addOptions)
  }).not.toThrow()
  expect(captureReads).toBe(1)
  expect(signalReads).toBe(1)
  expect(reports).toEqual([false, true])

  // Removing with capture: false must not clear the capture: true registration.
  fakeWindow.removeEventListener('beforeunload', handler, false)
  expect(reports).toEqual([false, true])

  let removeCaptureReads = 0
  fakeWindow.removeEventListener('beforeunload', handler, {
    get capture() {
      removeCaptureReads += 1
      return true
    }
  })
  expect(removeCaptureReads).toBe(1)
  expect(reports).toEqual([false, true, false])
})

it('detaches abort listeners when beforeunload handlers are explicitly removed', () => {
  let abortAdds = 0
  let abortRemoves = 0
  const controller = new AbortController()
  const signal = controller.signal

  EventTarget.prototype.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (this === signal && type === 'abort') {
      abortAdds += 1
    }
    originalAdd.call(this, type, listener, options)
  }
  EventTarget.prototype.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (this === signal && type === 'abort') {
      abortRemoves += 1
    }
    originalRemove.call(this, type, listener, options)
  }

  installBrowserGuestBeforeUnloadProtection((protectedPage) => {
    reports.push(protectedPage)
  })

  const handler = (): void => {}
  for (let i = 0; i < 100; i += 1) {
    fakeWindow.addEventListener('beforeunload', handler, { signal })
    fakeWindow.removeEventListener('beforeunload', handler)
  }

  expect(abortAdds).toBe(100)
  expect(abortRemoves).toBe(100)
  expect(reports.at(-1)).toBe(false)
})
