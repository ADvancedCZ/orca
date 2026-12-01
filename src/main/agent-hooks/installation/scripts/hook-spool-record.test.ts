import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runProcess } from '@orca/process-host'

import { buildPosixHookSpoolLines } from './hook-stdin-contract'
import { readSpoolFile } from '../../../../shared/agent-hook-listener/transport/agent-hook-spool'
import { wslHookRelayEndpointFilePath } from '../../../../shared/agent-hook-listener/transport/wsl-hook-relay-contract'

describe('POSIX hook spool record', () => {
  it.skipIf(process.platform === 'win32')(
    'spools only Claude tool identity during a WSL relay outage',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'orca-wsl-spool-'))
      try {
        const endpoint = wslHookRelayEndpointFilePath(dir, 'test')
        await mkdir(dirname(endpoint), { recursive: true })
        await writeFile(endpoint, '')
        const scriptPath = join(dir, 'hook.sh')
        await writeFile(
          scriptPath,
          ['payload=$(cat)', ...buildPosixHookSpoolLines('claude'), 'spool_hook_event'].join('\n')
        )
        const result = await runProcess({
          program: '/bin/sh',
          args: [scriptPath],
          env: {
            PATH: '/usr/bin:/bin',
            ORCA_PANE_KEY: 'tab1:pane',
            ORCA_AGENT_HOOK_ENDPOINT: endpoint
          },
          input: JSON.stringify({
            hook_event_name: 'PostToolUse',
            session_id: 'session-1',
            prompt_id: 'a0000000-1111-4111-8111-111111111111',
            tool_use_id: 'tool-1',
            tool_name: 'Bash',
            tool_input: { command: 'private input' },
            tool_response: 'private output'
          }),
          timeoutMs: 5000
        })
        expect(result.code).toBe(0)
        const spool = join(dirname(endpoint), 'spool')
        const [file] = await readdir(spool)
        const { records } = readSpoolFile(join(spool, file))
        expect(records.map((record) => record.payload)).toEqual([
          {
            hook_event_name: 'PostToolUse',
            session_id: 'session-1',
            prompt_id: 'a0000000-1111-4111-8111-111111111111',
            tool_use_id: 'tool-1',
            tool_name: 'Bash'
          }
        ])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === 'win32')(
    'writes one replayable line for line breaks, quotes and non-UTF-8 bytes in values and a multi-line payload',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'orca-spool-record-'))
      try {
        const endpoint = join(dir, 'endpoint.env')
        await writeFile(endpoint, '')
        const scriptPath = join(dir, 'hook.sh')
        await writeFile(
          scriptPath,
          [
            'payload=$(cat)',
            // Shell-set, so the value can hold a byte that is not UTF-8.
            `ORCA_TAB_ID=$(printf 't\\377"\\\\\\tx\\r')`,
            ...buildPosixHookSpoolLines('claude'),
            'spool_hook_event'
          ].join('\n')
        )
        const result = await runProcess({
          program: '/bin/sh',
          args: [scriptPath],
          env: {
            PATH: '/usr/bin:/bin',
            LC_ALL: 'en_US.UTF-8',
            ORCA_PANE_KEY: 'tab1:pa\nne\r',
            ORCA_WORKTREE_ID: 'w"\\x',
            ORCA_AGENT_HOOK_ENDPOINT: endpoint
          },
          input: '{\n  "hook_event_name": "Stop",\n  "msg": "a\\nb"\n}\n',
          timeoutMs: 5000
        })
        expect(result.code).toBe(0)
        const [file] = await readdir(join(dir, 'spool'))
        const { records } = readSpoolFile(join(dir, 'spool', file))
        expect(records).toHaveLength(1)
        expect(records[0]).toMatchObject({
          paneKey: 'tab1:pa ne ',
          tabId: 't�"\\ x ',
          worktreeId: 'w"\\x',
          source: 'claude',
          payload: { hook_event_name: 'Stop', msg: 'a\nb' }
        })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  )
})
