import type { AgentHookEventPayload } from '../../../shared/agent-hook-listener/listener-event'
import { MAX_CLAUDE_SETTLED_REQUESTS } from '../../../shared/agent-hook-listener/claude-settled-permission-requests'

export type PaneModelWait = {
  paneKey: string
  tools: Set<string>
  since: number
  turnKey: string
  session?: string
  connectionId?: string | null
  providerPromptId?: string
  hostTurnRevision?: string
  transcriptPath?: string
  transcriptReadSince?: number
  clearStall?: () => void
  replayedToolEndAt?: number
  toolReplayRevision?: number
  settledToolIds?: Set<string>
}

const TOOL_ENDS = new Set(['PostToolUse', 'PostToolUseFailure'])

export function canRestoreModelWait(
  event: AgentHookEventPayload,
  previous: AgentHookEventPayload | undefined
): boolean {
  return (
    event.hookEventName === 'UserPromptSubmit' &&
    event.toolAgentId === undefined &&
    event.payload.state === 'working' &&
    (previous?.payload.state !== 'done' ||
      (event.providerPromptId !== undefined &&
        event.providerPromptId !== previous.providerPromptId))
  )
}

export function matchesModelWaitTurn(wait: PaneModelWait, event: AgentHookEventPayload): boolean {
  const { providerPromptId, hostTurnRevision } = event
  const session = event.providerSession?.id
  return (
    event.toolAgentId === undefined &&
    session !== undefined &&
    wait.session === session &&
    wait.connectionId === event.connectionId &&
    (providerPromptId !== undefined && wait.providerPromptId !== undefined
      ? providerPromptId === wait.providerPromptId
      : hostTurnRevision !== undefined && hostTurnRevision === wait.hostTurnRevision)
  )
}

export function applyModelWaitToolUse(
  wait: PaneModelWait,
  name: string,
  toolUseId: string | undefined
): void {
  if (name === 'PreToolUse') {
    wait.tools.add(toolUseId ?? '')
  } else if (TOOL_ENDS.has(name)) {
    if (toolUseId === undefined) {
      wait.tools.clear()
    } else if (wait.connectionId) {
      settleModelWaitTool(wait, toolUseId)
    } else {
      wait.tools.delete(toolUseId)
    }
  }
}

function settleModelWaitTool(wait: PaneModelWait, toolUseId: string): boolean {
  const settled = (wait.settledToolIds ??= new Set())
  if (!settled.has(toolUseId)) {
    if (settled.size === MAX_CLAUDE_SETTLED_REQUESTS) {
      const oldest = settled.values().next().value
      if (oldest !== undefined) {
        settled.delete(oldest)
      }
    }
    settled.add(toolUseId)
  }
  return wait.tools.delete(toolUseId)
}

export function finishModelWaitBatch(wait: PaneModelWait): void {
  if (wait.connectionId) {
    let remembered = 0
    for (const toolUseId of wait.tools) {
      settleModelWaitTool(wait, toolUseId)
      remembered += 1
      if (remembered === MAX_CLAUDE_SETTLED_REQUESTS) {
        break
      }
    }
  }
  wait.tools.clear()
}

export function restoreModelWaitTools(
  wait: PaneModelWait,
  event: AgentHookEventPayload,
  name: string
): void {
  let changed = false
  for (const request of event.claudeSettledRequests ?? []) {
    if (request.toolAgentId === undefined) {
      changed = settleModelWaitTool(wait, request.toolUseId) || changed
    }
  }
  if (event.toolUseId !== undefined && TOOL_ENDS.has(name)) {
    changed = settleModelWaitTool(wait, event.toolUseId) || changed
  } else if (
    name === 'PreToolUse' &&
    event.toolUseId !== undefined &&
    wait.tools.size < MAX_CLAUDE_SETTLED_REQUESTS &&
    !wait.settledToolIds?.has(event.toolUseId) &&
    !wait.tools.has(event.toolUseId)
  ) {
    wait.tools.add(event.toolUseId)
    changed = true
  }
  if (changed) {
    wait.toolReplayRevision = (wait.toolReplayRevision ?? 0) + 1
    if (wait.tools.size === 0) {
      // Time the tool spent running cannot count as silence from the model.
      wait.replayedToolEndAt = Date.now()
    }
  }
}
