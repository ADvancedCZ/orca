import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { IPty } from 'node-pty'
import { resolveCommandOnLocalPath } from '../../ipc/command-path/command-path-resolver'
import {
  ensureNodePtySpawnHelperExecutable,
  spawnPtyExecutable
} from '../../providers/local-pty/local-pty-executable-spawn'
import { hostShellEnvironment } from '../../runtime/agent-session/environment/structured-agent-shell-environment'
import { resolvePathEnvKey } from '../../pty/environment/windows-path-segment-merge'
import { stripInheritedAgentSessionEnv } from '../../../shared/agent-launch/startup/parent-agent-session-env'

export async function quotaCliLaunch(agent: 'agy' | 'devin') {
  const raw = await hostShellEnvironment()
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  stripInheritedAgentSessionEnv(env)
  const home = homedir()
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const installDirs = [join(home, '.local', 'bin')]
  if (agent === 'agy') {
    installDirs.push(join(home, '.gemini', 'bin'))
  }
  if (process.platform === 'win32') {
    installDirs.push(
      agent === 'agy' ? join(local, 'agy', 'bin') : join(local, 'devin', 'cli', 'bin')
    )
  }
  const pathKey = resolvePathEnvKey(env, process.platform)
  env[pathKey] = [env[pathKey], ...installDirs].filter(Boolean).join(delimiter)
  // Both Windows installers ship native executables. Never interpret a shell wrapper.
  const name = process.platform === 'win32' ? `${agent}.exe` : agent
  const program = await resolveCommandOnLocalPath(name, { env, cwd: '' })
  return program ? { program, env, home } : null
}

export async function runHiddenQuotaPtyProbe<T>(options: {
  agent: 'agy' | 'devin'
  program: string
  env: Record<string, string>
  signal: AbortSignal
  args: (dir: string) => Promise<string[]> | string[]
  observe: (proc: IPty, dir: string, signal: AbortSignal) => Promise<T | null>
  afterExit?: () => Promise<void>
}): Promise<T | null> {
  const { spawn } = await import('node-pty')
  ensureNodePtySpawnHelperExecutable()
  const dir = await mkdtemp(join(tmpdir(), `orca-quota-${options.agent}-`))
  const lifetime = new AbortController()
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000), lifetime.signal])
  try {
    const args = await options.args(dir)
    if (signal.aborted) {
      return null
    }
    const proc = spawnPtyExecutable({
      file: options.program,
      args,
      env: options.env,
      cwd: dir,
      cols: 120,
      rows: 30,
      ptySpawn: spawn
    })
    const exit = new Promise<boolean>((resolve) => {
      proc.onExit(() => {
        lifetime.abort()
        resolve(true)
      })
    })
    try {
      return await options.observe(proc, dir, signal)
    } finally {
      if (!lifetime.signal.aborted) {
        proc.kill()
      }
      if (await Promise.race([exit, delay(1_500, false, { ref: false })])) {
        await options.afterExit?.()
      }
    }
  } finally {
    lifetime.abort()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
