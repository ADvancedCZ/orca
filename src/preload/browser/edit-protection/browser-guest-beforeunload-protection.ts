/** Runs in the page's main world before page scripts can register unload protection. */
export function installBrowserGuestBeforeUnloadProtection(
  report: (protectedPage: boolean) => void
): void {
  const listeners = new Map<EventListenerOrEventListenerObject, Set<boolean>>()
  let protectedPage: boolean | undefined
  const captureOf = (options?: boolean | AddEventListenerOptions): boolean =>
    typeof options === 'boolean' ? options : options?.capture === true
  const sync = (): void => {
    const next = listeners.size > 0 || window.onbeforeunload !== null
    if (next !== protectedPage) {
      protectedPage = next
      report(next)
    }
  }
  const add = EventTarget.prototype.addEventListener
  const remove = EventTarget.prototype.removeEventListener
  EventTarget.prototype.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    add.call(this, type, listener, options)
    if (this !== window || type !== 'beforeunload' || !listener) {
      return
    }
    const signal = typeof options === 'object' ? options?.signal : undefined
    if (signal?.aborted) {
      return
    }
    const capture = captureOf(options)
    const captures = listeners.get(listener) ?? new Set<boolean>()
    if (captures.has(capture)) {
      return
    }
    captures.add(capture)
    listeners.set(listener, captures)
    signal?.addEventListener(
      'abort',
      () => {
        captures.delete(capture)
        if (captures.size === 0) {
          listeners.delete(listener)
        }
        sync()
      },
      { once: true }
    )
    sync()
  }
  EventTarget.prototype.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    remove.call(this, type, listener, options)
    if (this !== window || type !== 'beforeunload' || !listener) {
      return
    }
    const captures = listeners.get(listener)
    captures?.delete(captureOf(options))
    if (captures?.size === 0) {
      listeners.delete(listener)
    }
    sync()
  }
  const wrapProperty = (prototype: object): void => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'onbeforeunload')
    if (!descriptor?.set || !descriptor.get) {
      return
    }
    Object.defineProperty(prototype, 'onbeforeunload', {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) {
        descriptor.set?.call(this, value)
        sync()
      }
    })
  }
  for (
    let prototype: object | null = window;
    prototype;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    wrapProperty(prototype)
  }
  for (const prototype of [HTMLElement.prototype, Document.prototype]) {
    wrapProperty(prototype)
  }
  sync()
}
