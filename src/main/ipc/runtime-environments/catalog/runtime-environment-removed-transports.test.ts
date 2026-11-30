import { afterEach, describe, expect, it, vi } from 'vitest'

type WatchMocks = {
  onRegistryChanged: (() => void) | undefined
  stopWatch: () => void
  readSaved: ReturnType<typeof vi.fn<() => Promise<Set<string> | null>>>
  heldIds: Set<string>
  retire: ReturnType<typeof vi.fn<(environmentId: string) => void>>
}

const mocks: WatchMocks = vi.hoisted(() => ({
  onRegistryChanged: undefined,
  stopWatch: vi.fn(),
  readSaved: vi.fn<() => Promise<Set<string> | null>>(),
  heldIds: new Set<string>(),
  retire: vi.fn<(environmentId: string) => void>()
}))

vi.mock('./runtime-environment-preference', () => ({
  watchRuntimeEnvironmentRegistry: (_root: string, onChanged: () => void) => {
    mocks.onRegistryChanged = onChanged
    return mocks.stopWatch
  }
}))
vi.mock('./runtime-environment-saved-ids', () => ({
  readSavedRuntimeEnvironmentIds: () => mocks.readSaved()
}))
vi.mock('../connections/runtime-environment-transport-retirement', () => ({
  listRuntimeEnvironmentTransportIds: () => new Set(mocks.heldIds),
  retireRemoteRuntimeTransports: (environmentId: string) => mocks.retire(environmentId)
}))

import {
  createRemovedRuntimeEnvironmentTransportRetirement,
  watchRemovedRuntimeEnvironmentTransports
} from './runtime-environment-removed-transports'

afterEach(() => {
  vi.clearAllMocks()
  mocks.heldIds.clear()
  mocks.onRegistryChanged = undefined
})

describe('createRemovedRuntimeEnvironmentTransportRetirement', () => {
  it('retires a server holding a transport once the registry stops listing it', () => {
    const retire = vi.fn()
    const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement(retire)

    retireRemoved(new Set(['a', 'b']), ['a', 'b'])
    expect(retire).not.toHaveBeenCalled()

    retireRemoved(new Set(['a']), ['a', 'b'])
    expect(retire.mock.calls).toEqual([['b']])
  })

  it('retires a server the last read listed even when it holds no socket of this module', () => {
    const retire = vi.fn()
    const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement(retire)

    retireRemoved(new Set(['a', 'relay-only']), [])
    retireRemoved(new Set(['a']), [])

    expect(retire.mock.calls).toEqual([['relay-only']])
  })

  it('retires nothing and keeps the last read when the registry is unreadable', () => {
    const retire = vi.fn()
    const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement(retire)

    retireRemoved(new Set(['a', 'b']), [])
    retireRemoved(null, ['b'])
    expect(retire).not.toHaveBeenCalled()

    retireRemoved(new Set(['a']), [])
    expect(retire.mock.calls).toEqual([['b']])
  })

  it('does not retire a server again once a later read no longer lists or holds it', () => {
    const retire = vi.fn()
    const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement(retire)

    retireRemoved(new Set(['a', 'b']), [])
    retireRemoved(new Set(['a']), [])
    retireRemoved(new Set(['a']), [])

    expect(retire.mock.calls).toEqual([['b']])
  })

  it('keeps retiring the other removed servers when one retirement fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const retire = vi.fn((environmentId: string) => {
      if (environmentId === 'throws') {
        throw new Error('close failed')
      }
      return environmentId === 'rejects'
        ? Promise.reject(new Error('async close failed'))
        : undefined
    })
    const retireRemoved = createRemovedRuntimeEnvironmentTransportRetirement(retire)

    retireRemoved(new Set(), ['throws', 'rejects', 'ok'])
    await Promise.resolve()

    expect(retire.mock.calls).toEqual([['throws'], ['rejects'], ['ok']])
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})

describe('watchRemovedRuntimeEnvironmentTransports', () => {
  it('closes the transports of a server removed outside the app', async () => {
    mocks.heldIds.add('kept').add('removed')
    mocks.readSaved.mockResolvedValue(new Set(['kept']))
    watchRemovedRuntimeEnvironmentTransports('/user-data')

    mocks.onRegistryChanged?.()

    await vi.waitFor(() => expect(mocks.retire.mock.calls).toEqual([['removed']]))
  })

  it('reads again after a change that lands during a read, and retires what the later read proves', async () => {
    mocks.heldIds.add('a').add('b')
    let finishFirstRead: (saved: Set<string>) => void = () => {}
    mocks.readSaved
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirstRead = resolve)))
      .mockResolvedValueOnce(new Set(['a']))
    watchRemovedRuntimeEnvironmentTransports('/user-data')

    mocks.onRegistryChanged?.()
    mocks.onRegistryChanged?.()
    mocks.onRegistryChanged?.()
    finishFirstRead(new Set(['a', 'b']))

    await vi.waitFor(() => expect(mocks.retire.mock.calls).toEqual([['b']]))
    expect(mocks.readSaved).toHaveBeenCalledTimes(2)
  })

  it('retires nothing after it is stopped', async () => {
    mocks.heldIds.add('removed')
    let finishRead: (saved: Set<string>) => void = () => {}
    mocks.readSaved.mockImplementationOnce(() => new Promise((resolve) => (finishRead = resolve)))
    const stop = watchRemovedRuntimeEnvironmentTransports('/user-data')

    mocks.onRegistryChanged?.()
    stop()
    finishRead(new Set())
    await new Promise((resolve) => setImmediate(resolve))

    expect(mocks.retire).not.toHaveBeenCalled()
    expect(mocks.stopWatch).toHaveBeenCalledTimes(1)
  })
})
