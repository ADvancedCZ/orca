import type { PtySpawnResult } from '../providers/pty/spawn-result'

export type DevinQuotaAccount = string | null
// The host commits the provider's original result; the account path stays off the wire.
export const localDevinQuotaAccounts = new WeakMap<PtySpawnResult, DevinQuotaAccount | undefined>()

function matchesHostDirectory(key: string, value: string | undefined): boolean {
  if (value === undefined || value === process.env[key]) {
    return true
  }
  // A Windows GUI can inherit only USERPROFILE while Git Bash supplies the same directory as HOME.
  if (key === 'HOME' && process.platform === 'win32') {
    const home = process.env.HOME || process.env.USERPROFILE
    return !!home && value.replaceAll('/', '\\') === home.replaceAll('/', '\\')
  }
  return false
}

export function devinQuotaLaunchAccount(
  env: NodeJS.ProcessEnv,
  deleted: readonly string[] = []
): DevinQuotaAccount | undefined {
  const managed = env.ORCA_DATA_ACCOUNT_PROVIDER === 'devin' && env.ORCA_DATA_ACCOUNT_DATA_HOME
  const homeKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'DEVIN_HOME', 'XDG_CONFIG_HOME']
  if (!managed) {
    homeKeys.push('XDG_DATA_HOME', 'XDG_STATE_HOME')
  }
  if (homeKeys.some((key) => deleted.includes(key) || !matchesHostDirectory(key, env[key]))) {
    return undefined
  }
  if (!managed) {
    return null
  }
  // Windows Devin reads its login under APPDATA; an XDG overlay alone cannot identify that login.
  if (
    process.platform === 'win32' ||
    env.DEVIN_HOME ||
    process.env.DEVIN_HOME ||
    deleted.includes('XDG_DATA_HOME') ||
    env.XDG_DATA_HOME !== managed ||
    env.XDG_STATE_HOME !== env.ORCA_DATA_ACCOUNT_STATE_HOME
  ) {
    return undefined
  }
  return managed
}
