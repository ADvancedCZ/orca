import {
  findAgentExecutableIndex,
  isAgentExecutableToken,
  withArgsAfterAgentExecutable
} from './agent-executable-args'
import {
  quoteStartupArg,
  tokenizeStartupCommand,
  type AgentStartupShell
} from './tui-agent-startup-shell'

export const ANTIGRAVITY_STATUSLINE_CLI_ENV = 'ORCA_ANTIGRAVITY_STATUSLINE_CLI'

const ANTIGRAVITY_EXECUTABLE_NAMES = ['agy', 'antigravity'] as const

const ANTIGRAVITY_NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'acp',
  'help',
  'install',
  'mcp',
  'mic-serve',
  'remote-control',
  'update',
  'version'
])

const ANTIGRAVITY_NON_INTERACTIVE_FLAGS = new Set(['-h', '--help', '-v', '--version'])

export type AntigravityStatusLineLaunchInspection = {
  executable: string
  geminiDir: string | null
}

export function findAntigravityExecutableIndex(
  tokens: readonly string[],
  shell: AgentStartupShell
): number {
  return findAgentExecutableIndex(tokens, shell, (token) =>
    isAgentExecutableToken(token, ANTIGRAVITY_EXECUTABLE_NAMES)
  )
}

function isSettingsFlag(token: string): boolean {
  return (
    token === '--settings' ||
    token === '-settings' ||
    token.startsWith('--settings=') ||
    token.startsWith('-settings=')
  )
}

function readGeminiDirArg(tokens: readonly string[], startIndex: number): string | null {
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--') {
      break
    }
    if ((token === '--gemini-dir' || token === '-gemini-dir') && index + 1 < tokens.length) {
      return tokens[index + 1] || null
    }
    if (token.startsWith('--gemini-dir=')) {
      return token.slice('--gemini-dir='.length) || null
    }
    if (token.startsWith('-gemini-dir=')) {
      return token.slice('-gemini-dir='.length) || null
    }
  }
  return null
}

/** Returns launch details only for interactive `agy` invocations safe to augment with `--settings`. */
export function inspectAntigravityStatusLineLaunch(
  command: string,
  shell: AgentStartupShell
): AntigravityStatusLineLaunchInspection | null {
  const parsed = tokenizeStartupCommand(command, shell)
  if (!parsed.ok) {
    return null
  }
  const index = findAntigravityExecutableIndex(parsed.tokens, shell)
  if (index < 0) {
    return null
  }
  const prefix = parsed.tokens.slice(0, index)
  if (
    prefix.some(
      (token, at) =>
        !(
          (shell === 'posix' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) ||
          (shell === 'powershell' && at === 0 && token === '&')
        )
    )
  ) {
    return null
  }
  const firstArg = parsed.tokens[index + 1]
  if (firstArg && ANTIGRAVITY_NON_INTERACTIVE_SUBCOMMANDS.has(firstArg.toLowerCase())) {
    return null
  }
  for (let i = index + 1; i < parsed.tokens.length; i += 1) {
    const token = parsed.tokens[i]
    if (token === '--') {
      break
    }
    if (isSettingsFlag(token) || ANTIGRAVITY_NON_INTERACTIVE_FLAGS.has(token)) {
      return null
    }
  }
  return {
    executable: parsed.tokens[index],
    geminiDir: readGeminiDirArg(parsed.tokens, index + 1)
  }
}

export function withAntigravitySettingsFile(
  command: string,
  settingsPath: string,
  shell: AgentStartupShell
): string {
  return (
    withArgsAfterAgentExecutable(
      command,
      shell,
      findAntigravityExecutableIndex,
      ` --settings ${quoteStartupArg(settingsPath, shell)}`
    ) ?? command
  )
}

export function formatAntigravityStatusLineCliEnvValue(
  cliLauncher: string,
  platform: NodeJS.Platform
): string {
  // Go's Windows cmd /c escapes quotes inside the command string to \", so quote in the env var instead.
  return platform === 'win32' ? `"${cliLauncher}"` : cliLauncher
}

export function buildAntigravityStatusLineSettingsJson(platform: NodeJS.Platform): string {
  const command =
    platform === 'win32'
      ? `%${ANTIGRAVITY_STATUSLINE_CLI_ENV}% antigravity-statusline`
      : `"$${ANTIGRAVITY_STATUSLINE_CLI_ENV}" antigravity-statusline`
  return JSON.stringify({
    statusLine: {
      type: 'command',
      command,
      stack_with_default: true
    }
  })
}

/** Fail closed on unparseable settings so Orca never overrides a user-configured status line. */
export function antigravitySettingsHasStatusLine(rawJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return true
    }
    return 'statusLine' in parsed && parsed.statusLine !== null && parsed.statusLine !== undefined
  } catch {
    return true
  }
}
