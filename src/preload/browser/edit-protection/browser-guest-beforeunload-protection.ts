type UnloadRegistration = {
  detachAbort?: () => void
}

const isOptionsObject = (
  options?: boolean | AddEventListenerOptions | EventListenerOptions
): options is AddEventListenerOptions =>
  options !== null && (typeof options === 'object' || typeof options === 'function')

const isValidListener = (
  listener: EventListenerOrEventListenerObject | null
): listener is EventListenerOrEventListenerObject =>
  typeof listener === 'function' || (typeof listener === 'object' && listener !== null)

/** Runs in the page's main world before page scripts can register unload protection. */
export function installBrowserGuestBeforeUnloadProtection(
  report: (protectedPage: boolean) => void
): void {
  const listeners = new Map<EventListenerOrEventListenerObject, Map<boolean, UnloadRegistration>>()
  let protectedPage: boolean | undefined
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
    if (this !== window || type !== 'beforeunload' || !isValidListener(listener)) {
      add.call(this, type, listener, options)
      return
    }
    let capture: boolean
    let signal: AbortSignal | undefined
    let forwarded: boolean | AddEventListenerOptions | undefined = options
    if (isOptionsObject(options)) {
      capture = Boolean(options.capture)
      const once = Boolean(options.once)
      const passive = options.passive
      signal = options.signal
      const normalized: AddEventListenerOptions = { capture, once }
      if (passive !== undefined) {
        normalized.passive = Boolean(passive)
      }
      if (signal !== undefined) {
        normalized.signal = signal
      }
      forwarded = normalized
    } else {
      capture = Boolean(options)
    }
    add.call(this, type, listener, forwarded)
    if (signal?.aborted) {
      return
    }
    const captures = listeners.get(listener)
    if (captures?.has(capture)) {
      return
    }
    const entry: UnloadRegistration = {}
    const nextCaptures = captures ?? new Map<boolean, UnloadRegistration>()
    nextCaptures.set(capture, entry)
    listeners.set(listener, nextCaptures)
    if (signal) {
      const onAbort = (): void => {
        const currentCaptures = listeners.get(listener)
        if (currentCaptures?.get(capture) !== entry) {
          return
        }
        currentCaptures.delete(capture)
        if (currentCaptures.size === 0) {
          listeners.delete(listener)
        }
        sync()
      }
      entry.detachAbort = () => {
        remove.call(signal, 'abort', onAbort)
      }
      add.call(signal, 'abort', onAbort, { once: true })
    }
    sync()
  }
  EventTarget.prototype.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (this !== window || type !== 'beforeunload' || !isValidListener(listener)) {
      remove.call(this, type, listener, options)
      return
    }
    const capture = isOptionsObject(options) ? Boolean(options.capture) : Boolean(options)
    remove.call(this, type, listener, capture)
    const captures = listeners.get(listener)
    const entry = captures?.get(capture)
    if (entry) {
      entry.detachAbort?.()
      captures?.delete(capture)
      if (captures?.size === 0) {
        listeners.delete(listener)
      }
    }
    sync()
  }
  const prototypes: unknown[] = [HTMLElement.prototype, Document.prototype]
  for (
    let prototype: unknown = window;
    prototype !== null && prototype !== undefined;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    prototypes.push(prototype)
  }
  for (const prototype of prototypes) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'onbeforeunload')
    if (!descriptor?.set || !descriptor.get) {
      continue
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
  sync()
}
