import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHookListenerState } from '../../../../../../shared/agent-hook-listener/listener-state'
import { normalizeHookPayload } from '../../../../../../shared/agent-hook-listener/normalization/normalize-hook-payload'
import { buildRelayHookEnvelope } from '../../../../../../wsl-guest/agent-hooks/publication/agent-hook-envelope-build'
import { AgentHookServer } from '../../../agent-hook-server'
import { TERMINAL_MODEL_WAIT_MS, type TerminalModelWait } from '../../../server-model-wait'
import { buildBody } from '../../server.test-fixtures'

vi.mock('../../../../../telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../../../../telemetry/cohort-classifier', () => ({ getCohortAtEmit: () => ({}) }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

const LEAD_SESSION = 'wsl-session-1'
const FIRST_PROMPT = 'a0000000-1111-4111-8111-111111111111'
const NEXT_PROMPT = 'a0000000-2222-4222-8222-222222222222'
const RELAY = 'wsl:Ubuntu'

function setupReconnect(confirmsModelWaitTurnEnd?: () => boolean) {
  const host = createHookListenerState()
  const server = new AgentHookServer()
  const waits: TerminalModelWait[] = []
  let clearedStalls = 0
  server.setTerminalPaneLifecycle({
    ownsProcess: () => true,
    isStopping: () => false,
    isReversibleStop: () => false,
    isPlaced: () => true,
    confirmsModelWaitTurnEnd,
    modelWaitElapsed: async (_paneKey, wait) => {
      if (waits.length === 0) {
        wait.onCleared?.(() => {
          clearedStalls += 1
        })
      }
      waits.push(wait)
      return true
    }
  })
  const buildEnvelope = (
    fields: Record<string, unknown>,
    listener = host
  ): ReturnType<typeof buildRelayHookEnvelope> => {
    const event = normalizeHookPayload(
      listener,
      'claude',
      buildBody({ session_id: LEAD_SESSION, prompt_id: FIRST_PROMPT, ...fields }),
      'production'
    )
    if (!event) {
      throw new Error(`Expected normalized Claude event for ${String(fields.hook_event_name)}`)
    }
    return buildRelayHookEnvelope(event, 'claude')
  }
  const live = (fields: Record<string, unknown>, listener = host) => {
    server.ingestRemote(buildEnvelope(fields, listener), RELAY)
  }
  const replay = (envelope: ReturnType<typeof buildRelayHookEnvelope>) => {
    server.beginRemoteRelaySession(RELAY)
    server.ingestRemote({ ...envelope, isReplay: true }, RELAY)
  }
  return {
    buildEnvelope,
    live,
    replay,
    waits,
    clearedStalls: () => clearedStalls
  }
}

const LONG_TOOL = {
  tool_name: 'Bash',
  tool_use_id: 'tool-long',
  tool_input: { command: 'sleep 900' }
}

it('keeps a replayed tool out of model time and waits a full interval after its completion', async () => {
  const { buildEnvelope, live, replay, waits } = setupReconnect()
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Run a long command' })
  live({ hook_event_name: 'PostToolBatch' })
  await vi.advanceTimersByTimeAsync(1000)
  replay(buildEnvelope({ hook_event_name: 'PreToolUse', ...LONG_TOOL }))

  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(0)

  replay(buildEnvelope({ hook_event_name: 'PostToolUse', ...LONG_TOOL }))
  const toolEnd = Date.now()
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS - 1)
  expect(waits).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(waits).toHaveLength(1)
  expect(waits[0]).toMatchObject({ since: toolEnd, toolMaybeOpen: false })
})

it('keeps a nested Claude replay out of the lead wait even while its tool set is empty', async () => {
  const { buildEnvelope, clearedStalls, live, replay, waits } = setupReconnect()
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Wait for my tool' })
  const childStart = buildEnvelope(
    { hook_event_name: 'PreToolUse', session_id: 'nested-session', ...LONG_TOOL },
    createHookListenerState()
  )
  replay(childStart)

  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(1)
  expect(waits[0].toolMaybeOpen).toBe(false)

  replay(buildEnvelope({ hook_event_name: 'PreToolUse', ...LONG_TOOL }))
  expect(waits[0].stillWaiting()).toBe(false)
  expect(clearedStalls()).toBe(0)

  replay({ ...childStart, hookEventName: 'PostToolUse' })
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(2)
  expect(waits[1].toolMaybeOpen).toBe(true)
  expect(clearedStalls()).toBe(0)
})

it('does not reopen an ended turn or attach its tool replay to the next turn', async () => {
  const { buildEnvelope, live, replay, waits } = setupReconnect()
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Run a command' })
  const oldTool = buildEnvelope({ hook_event_name: 'PreToolUse', ...LONG_TOOL })
  live({ hook_event_name: 'Stop' })

  replay(oldTool)
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(0)

  live({ hook_event_name: 'UserPromptSubmit', prompt_id: NEXT_PROMPT, prompt: 'Run a command' })
  replay(oldTool)
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(1)
  expect(waits[0].toolMaybeOpen).toBe(false)
})

it('observes a worker whose prompt first reached the desktop as a relay replay', async () => {
  const { buildEnvelope, replay, waits } = setupReconnect()
  replay(buildEnvelope({ hook_event_name: 'UserPromptSubmit', prompt: 'Run while reconnecting' }))

  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits).toHaveLength(1)
})

it('accepts tool replay for a turn first seen live without a turn-open signal', async () => {
  const { buildEnvelope, live, replay, waits } = setupReconnect()
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Previous turn' })
  const restartedHost = createHookListenerState()
  replay(
    buildEnvelope(
      { hook_event_name: 'UserPromptSubmit', prompt_id: NEXT_PROMPT, prompt: 'Next turn' },
      restartedHost
    )
  )
  live(
    {
      hook_event_name: 'PostToolUse',
      prompt_id: NEXT_PROMPT,
      ...LONG_TOOL,
      tool_use_id: 'tool-done'
    },
    restartedHost
  )
  replay(
    buildEnvelope(
      { hook_event_name: 'PreToolUse', prompt_id: NEXT_PROMPT, ...LONG_TOOL },
      restartedHost
    )
  )

  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits[0]?.toolMaybeOpen).toBe(true)
})

it('retires recovered tool IDs on batch replay even when individual completions were lost', async () => {
  const { buildEnvelope, live, replay, waits } = setupReconnect()
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Run a batch' })
  live({ hook_event_name: 'PostToolBatch' })
  for (let index = 0; index < 20; index += 1) {
    const id = `tool-batch-${index}`
    replay(buildEnvelope({ hook_event_name: 'PreToolUse', ...LONG_TOOL, tool_use_id: id }))
    replay(
      buildEnvelope({
        hook_event_name: 'PostToolBatch',
        tool_calls: [{ tool_use_id: id }]
      })
    )
    replay(buildEnvelope({ hook_event_name: 'PreToolUse', ...LONG_TOOL, tool_use_id: id }))
  }
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(waits[0]?.toolMaybeOpen).toBe(false)
})

it('keeps a recorded stall until a replayed turn end is confirmed by the terminal', async () => {
  let screenShowsDone = false
  const { buildEnvelope, clearedStalls, live, replay } = setupReconnect(() => screenShowsDone)
  live({ hook_event_name: 'UserPromptSubmit', prompt: 'Wait for a result' })
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  const stop = buildEnvelope({ hook_event_name: 'Stop' })
  replay(stop)
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(clearedStalls()).toBe(0)

  screenShowsDone = true
  replay(stop)
  expect(clearedStalls()).toBe(1)
})

it('routes WSL-relayed Claude hooks through server-model-wait and clears on Stop', async () => {
  const host = createHookListenerState()
  const server = new AgentHookServer()
  const observed: TerminalModelWait[] = []
  let cleared = 0
  server.setTerminalPaneLifecycle({
    ownsProcess: () => true,
    isStopping: () => false,
    isReversibleStop: () => false,
    isPlaced: () => true,
    modelWaitElapsed: async (_paneKey, wait) => {
      observed.push(wait)
      if (observed.length === 1) {
        wait.onCleared?.(() => {
          cleared += 1
        })
      }
      return true
    }
  })

  const relayClaude = (fields: Record<string, unknown>, options?: { isReplay?: boolean }) => {
    const body = buildBody({ session_id: 'wsl-session-1', ...fields })
    const event = normalizeHookPayload(host, 'claude', body, 'production')
    if (!event) {
      throw new Error(`Expected normalized Claude event for ${String(fields.hook_event_name)}`)
    }
    const envelope = buildRelayHookEnvelope(event, 'claude')
    server.ingestRemote(
      options?.isReplay ? { ...envelope, isReplay: true } : envelope,
      'wsl:Ubuntu'
    )
  }

  relayClaude({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the WSL build' })
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(observed).toHaveLength(1)
  expect(observed[0].stillWaiting()).toBe(true)

  // A cached replay after relay reconnect must not clear the confirmed stall or reset `since`.
  relayClaude(
    { hook_event_name: 'UserPromptSubmit', prompt: 'Fix the WSL build' },
    { isReplay: true }
  )
  expect(cleared).toBe(0)
  expect(observed[0].stillWaiting()).toBe(true)

  // A subsequent fresh WSL tool hook clears the recorded wait and advances `since`.
  relayClaude({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'tool-1',
    tool_input: { command: 'pnpm test' }
  })
  expect(cleared).toBe(1)
  expect(observed[0].stillWaiting()).toBe(false)

  // Stop ends the model-wait timer so no further wait elapses.
  relayClaude({ hook_event_name: 'Stop' })
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(observed).toHaveLength(1)
})

it('deletes batching pane keys when panes close without SessionEnd across create/remove cycles', async () => {
  const host = createHookListenerState()
  const server = new AgentHookServer()
  const observedPanes: { paneKey: string; toolMaybeOpen: boolean }[] = []
  server.setTerminalPaneLifecycle({
    ownsProcess: () => true,
    isStopping: () => false,
    isReversibleStop: () => false,
    isPlaced: () => true,
    modelWaitElapsed: async (paneKey, wait) => {
      observedPanes.push({ paneKey, toolMaybeOpen: wait.toolMaybeOpen })
      return false
    }
  })

  const relayForPane = (paneKey: string, fields: Record<string, unknown>) => {
    const tabId = paneKey.split(':')[0]
    const body = buildBody(
      {
        session_id: `session-${paneKey}`,
        ...fields
      },
      { paneKey, tabId }
    )
    const event = normalizeHookPayload(host, 'claude', body, 'production')
    if (!event) {
      throw new Error(`Expected normalized Claude event for ${String(fields.hook_event_name)}`)
    }
    server.ingestRemote(buildRelayHookEnvelope(event, 'claude'), 'wsl:Ubuntu')
  }

  // Create and close 20 panes after PostToolBatch with no SessionEnd; none should retain batching state.
  const panes = Array.from(
    { length: 20 },
    (_, i) => `tab_batch_${i}:11111111-1111-4111-8111-${String(i).padStart(12, '0')}`
  )
  for (const paneKey of panes) {
    relayForPane(paneKey, { hook_event_name: 'UserPromptSubmit', prompt: 'run' })
    relayForPane(paneKey, { hook_event_name: 'PostToolBatch' })
    server.clearPaneState(paneKey)
  }

  // Reopening each pane with an open tool (and no new PostToolBatch) must still observe model-wait
  // with toolMaybeOpen: true rather than being suppressed by a retained batching key.
  for (const paneKey of panes) {
    relayForPane(paneKey, { hook_event_name: 'UserPromptSubmit', prompt: 'again' })
    relayForPane(paneKey, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'tool-open',
      tool_input: { command: 'sleep 1' }
    })
  }
  await vi.advanceTimersByTimeAsync(TERMINAL_MODEL_WAIT_MS)
  expect(observedPanes).toHaveLength(20)
  expect(observedPanes.every((entry) => entry.toolMaybeOpen)).toBe(true)
})
