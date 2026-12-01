import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { isAgentStatusHooksEnabled } from '../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import type { TuiAgent } from '../../shared/agent-launch/catalog/tui-agent'
import { isTuiAgentEnabled } from '../../shared/agent-launch/catalog/tui-agent-selection'
import {
  ANTIGRAVITY_STATUSLINE_CLI_ENV,
  antigravitySettingsHasStatusLine,
  buildAntigravityStatusLineSettingsJson,
  formatAntigravityStatusLineCliEnvValue,
  inspectAntigravityStatusLineLaunch,
  withAntigravitySettingsFile
} from '../../shared/agent-launch/startup/antigravity-statusline-launch'
import { SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV } from '../../shared/agent-launch/startup/setup-agent-sequencing'
import type { AgentStartupShell } from '../../shared/agent-launch/startup/tui-agent-startup-shell'
import { getAppEnvironment, hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import type { GlobalSettings } from '../../shared/settings/global-settings-types'
import { DEV_COMMAND_NAME, DEV_LAUNCHER_DIR } from '../cli/installation/cli-install-constants'
import { ensureDevLauncher } from '../cli/launchers/cli-dev-launcher'
import { ensureLinuxTerminalOrcaCliShimDir } from '../cli/launchers/linux-terminal-orca-cli-shim'
import { getBundledLauncherPath } from '../cli/packaged-assets/bundled-cli-launcher-path'
import { resolveCommandOnLocalPath } from '../ipc/command-path/command-path-resolver'
import { deleteRequestedEnvKeys } from '../ipc/pty/host-env/path'
import { mergePersistedWindowsPath } from '../pty/environment/windows-environment-path'

const HELP_PROBE_TIMEOUT_MS = 5_000
const HELP_PROBE_MAX_BYTES = 64 * 1024
const FAILED_PROBE_RETRY_MS = 5 * 60_000

type SettingsFlagProbe = {
  identity: string
  promise: Promise<boolean>
  retryAt?: number
}

const settingsFlagProbes = new Map<string, SettingsFlagProbe>()

function stripInheritedCliEnv(
  env: Record<string, string> | undefined,
  envToDelete: string[]
): Record<string, string> | undefined {
  const next = env ? { ...env } : undefined
  if (next) {
    delete next[ANTIGRAVITY_STATUSLINE_CLI_ENV]
  }
  if (!envToDelete.includes(ANTIGRAVITY_STATUSLINE_CLI_ENV)) {
    envToDelete.push(ANTIGRAVITY_STATUSLINE_CLI_ENV)
  }
  return next
}

async function isRegularFile(candidate: string | null | undefined): Promise<boolean> {
  if (!candidate || !isAbsolute(candidate)) {
    return false
  }
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}

async function userAntigravitySettingsHasStatusLine(
  geminiDir: string | null,
  env: Record<string, string>
): Promise<boolean> {
  const home =
    (process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) ||
    homedir()
  const settingsPath = geminiDir
    ? join(geminiDir, 'antigravity-cli', 'settings.json')
    : join(home, '.gemini', 'antigravity-cli', 'settings.json')
  try {
    const content = await readFile(settingsPath, 'utf8')
    return antigravitySettingsHasStatusLine(content)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null
    return code !== 'ENOENT'
  }
}

async function supportsAntigravitySettingsFlag(
  executablePath: string,
  env: Record<string, string>,
  cwd: string | undefined
): Promise<boolean> {
  const stats = await stat(executablePath).catch(() => null)
  if (!stats?.isFile()) {
    return false
  }
  const identity = `${stats.size}:${stats.mtimeMs}`
  const now = Date.now()
  const cached = settingsFlagProbes.get(executablePath)
  if (cached?.identity === identity && (cached.retryAt === undefined || now < cached.retryAt)) {
    return cached.promise
  }
  const entry: SettingsFlagProbe = {
    identity,
    retryAt: now + FAILED_PROBE_RETRY_MS,
    promise: runProcess({
      program: executablePath,
      args: ['--help'],
      cwd,
      env,
      timeoutMs: HELP_PROBE_TIMEOUT_MS,
      maxOutputBytes: HELP_PROBE_MAX_BYTES
    })
      .then((result) => {
        if (result.timedOut) {
          return false
        }
        const combined = `${result.stdout}\n${result.stderr}`
        if (!combined.trim()) {
          return false
        }
        // Binary answered --help cleanly; cache permanently for this file identity.
        entry.retryAt = undefined
        return /--settings\b/.test(combined)
      })
      .catch(() => false)
  }
  settingsFlagProbes.set(executablePath, entry)
  return entry.promise
}

async function resolveOrcaCliLauncher(userDataPath: string): Promise<string | null> {
  const appEnv = hasAppEnvironment() ? getAppEnvironment() : null
  const hostLauncher = appEnv?.getCliLauncherPath?.() ?? null
  if (await isRegularFile(hostLauncher)) {
    return hostLauncher
  }
  const isPackaged = appEnv?.isPackaged() ?? false
  if (isPackaged) {
    if (process.platform === 'linux') {
      const shimDir = ensureLinuxTerminalOrcaCliShimDir({ userDataPath })
      const shimLauncher = shimDir ? join(shimDir, 'orca') : null
      if (await isRegularFile(shimLauncher)) {
        return shimLauncher
      }
    }
    const bundled = process.resourcesPath
      ? getBundledLauncherPath(process.platform, process.resourcesPath)
      : null
    return (await isRegularFile(bundled)) ? bundled : null
  }
  const devLauncher = join(
    userDataPath,
    ...DEV_LAUNCHER_DIR,
    process.platform === 'win32' ? `${DEV_COMMAND_NAME}.cmd` : DEV_COMMAND_NAME
  )
  if (await isRegularFile(devLauncher)) {
    return devLauncher
  }
  if (!appEnv) {
    return null
  }
  const created = await ensureDevLauncher({
    platform: process.platform,
    userDataPath,
    execPath: process.execPath,
    cliEntryPath: join(appEnv.getAppPath(), 'out', 'cli', 'index.js'),
    commandName: DEV_COMMAND_NAME
  }).catch(() => null)
  return (await isRegularFile(created)) ? created : null
}

async function ensureAntigravityStatusLineSettingsFile(userDataPath: string): Promise<string> {
  const filePath = join(userDataPath, 'antigravity', 'statusline-settings.json')
  const content = buildAntigravityStatusLineSettingsJson(process.platform)
  try {
    if ((await readFile(filePath, 'utf8')) === content) {
      return filePath
    }
  } catch {
    // Missing or unreadable overlay is rewritten below.
  }
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  let renamed = false
  try {
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
    renamed = true
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {})
    }
  }
  return filePath
}

export async function prepareAntigravityStatusLineLaunch(options: {
  command: string | undefined
  agent?: TuiAgent
  env: Record<string, string> | undefined
  envToDelete: string[]
  cwd?: string
  connectionId?: string | null
  isWsl?: boolean
  isFreshLaunch: boolean
  shell: AgentStartupShell
  settings?: GlobalSettings
}): Promise<{ env: Record<string, string> | undefined; command: string | undefined }> {
  const env = stripInheritedCliEnv(options.env, options.envToDelete)
  const command = options.command
  const sequenced = env?.[SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV]
  const targetCommand = sequenced ?? command
  if (
    !options.isFreshLaunch ||
    !targetCommand ||
    options.connectionId ||
    options.isWsl ||
    (options.agent && options.agent !== 'antigravity') ||
    !isAgentStatusHooksEnabled(options.settings) ||
    !isTuiAgentEnabled('antigravity', options.settings?.disabledTuiAgents)
  ) {
    return { env, command }
  }
  const inspection = inspectAntigravityStatusLineLaunch(targetCommand, options.shell)
  if (!inspection) {
    return { env, command }
  }
  const userDataPath = hasAppEnvironment() ? getAppEnvironment().getPath('userData') : null
  if (!userDataPath) {
    return { env, command }
  }
  const probeEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) {
      probeEnv[key] = value
    }
  }
  deleteRequestedEnvKeys(probeEnv, options.envToDelete)
  mergePersistedWindowsPath(probeEnv)
  if (await userAntigravitySettingsHasStatusLine(inspection.geminiDir, probeEnv)) {
    return { env, command }
  }
  const executablePath = await resolveCommandOnLocalPath(inspection.executable, {
    env: probeEnv,
    cwd: options.cwd
  })
  if (
    !executablePath ||
    !(await supportsAntigravitySettingsFlag(executablePath, probeEnv, options.cwd))
  ) {
    return { env, command }
  }
  const cliLauncher = await resolveOrcaCliLauncher(userDataPath)
  if (!cliLauncher) {
    return { env, command }
  }
  let settingsPath: string
  try {
    settingsPath = await ensureAntigravityStatusLineSettingsFile(userDataPath)
  } catch {
    return { env, command }
  }
  const nextCommand = withAntigravitySettingsFile(targetCommand, settingsPath, options.shell)
  if (nextCommand === targetCommand) {
    return { env, command }
  }
  const deletionIndex = options.envToDelete.indexOf(ANTIGRAVITY_STATUSLINE_CLI_ENV)
  if (deletionIndex !== -1) {
    options.envToDelete.splice(deletionIndex, 1)
  }
  const nextEnv: Record<string, string> = {
    ...env,
    [ANTIGRAVITY_STATUSLINE_CLI_ENV]: formatAntigravityStatusLineCliEnvValue(
      cliLauncher,
      process.platform
    )
  }
  if (sequenced !== undefined) {
    nextEnv[SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV] = nextCommand
    return { env: nextEnv, command }
  }
  return { env: nextEnv, command: nextCommand }
}
