import { afterEach, expect, it, vi } from 'vitest'
import { devinQuotaLaunchAccount } from './devin-quota-launch-account'

afterEach(() => vi.unstubAllEnvs())

it.runIf(process.platform === 'win32')(
  'attributes a Git Bash HOME only to the same Windows profile',
  () => {
    vi.stubEnv('HOME', undefined)
    vi.stubEnv('USERPROFILE', 'C:\\Users\\Orca Tester')
    const shell = { HOME: 'C:/Users/Orca Tester' }
    expect(devinQuotaLaunchAccount(shell)).toBeNull()
    expect(devinQuotaLaunchAccount({ HOME: 'C:/Users/Other' })).toBeUndefined()
    expect(devinQuotaLaunchAccount(shell, ['HOME'])).toBeUndefined()
    vi.stubEnv('HOME', 'D:\\custom-home')
    expect(devinQuotaLaunchAccount(shell)).toBeUndefined()
  }
)
