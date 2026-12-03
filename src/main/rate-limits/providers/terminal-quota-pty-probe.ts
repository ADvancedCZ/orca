import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { usesNodePtySpawnHelper } from '../../orcad/native-runtime/node-pty-spawn-helper'
import type { IPty } from 'node-pty'
import { resolveCommandOnLocalPath } from '../../ipc/command-path/command-path-resolver'
import {
  getNodePtySpawnHelperCandidates,
  spawnPtyExecutable
} from '../../providers/local-pty/local-pty-executable-spawn'
import { hostShellEnvironment } from '../../runtime/agent-session/environment/structured-agent-shell-environment'
import { resolvePathEnvKey } from '../../pty/environment/windows-path-segment-merge'
import { stripInheritedAgentSessionEnv } from '../../../shared/agent-launch/startup/parent-agent-session-env'

export async function devinQuotaCliLaunch() {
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
  if (process.platform === 'win32') {
    installDirs.push(join(local, 'devin', 'cli', 'bin'))
  }
  const pathKey = resolvePathEnvKey(env, process.platform)
  env[pathKey] = [env[pathKey], ...installDirs].filter(Boolean).join(delimiter)
  // The Windows installer ships a native executable.
  const name = process.platform === 'win32' ? 'devin.exe' : 'devin'
  const program = await resolveCommandOnLocalPath(name, { env, cwd: '' })
  return program ? { program, env } : null
}

export async function runHiddenQuotaPtyProbe<T>(options: {
  program: string
  env: Record<string, string>
  signal: AbortSignal
  args: string[]
  observe: (proc: IPty, signal: AbortSignal) => Promise<T | null>
}): Promise<T | null> {
  const { spawn } = await import('node-pty')
  if (usesNodePtySpawnHelper(process.platform)) {
    for (const candidate of getNodePtySpawnHelperCandidates()) {
      const info = await stat(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error
        }
        return null
      })
      if (info) {
        if ((info.mode & 0o111) === 0) {
          await chmod(candidate, info.mode | 0o755)
        }
        break
      }
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'orca-quota-devin-'))
  const lifetime = new AbortController()
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000), lifetime.signal])
  try {
    if (signal.aborted) {
      return null
    }
    const proc = spawnPtyExecutable({
      file: options.program,
      args: options.args,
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
      return await options.observe(proc, signal)
    } finally {
      if (!lifetime.signal.aborted) {
        proc.kill()
      }
      await Promise.race([exit, delay(1_500, false, { ref: false })])
    }
  } finally {
    lifetime.abort()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
