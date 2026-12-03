import { getAppEnvironment, hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { getManagedDataAccountService } from '../managed-data-accounts/service'
import type { DevinQuotaAccount } from './devin-quota-launch-account'

export function selectedDevinQuotaAccount(): DevinQuotaAccount | undefined {
  if (!hasAppEnvironment()) {
    return undefined
  }
  try {
    const { XDG_DATA_HOME } = getManagedDataAccountService().launchEnvironment('devin')
    return XDG_DATA_HOME || null
  } catch {
    return undefined
  }
}

export function clearQuotaOnDevinAccountChange(clear: () => void): void {
  if (!hasAppEnvironment()) {
    return
  }
  let selected = selectedDevinQuotaAccount()
  const unsubscribe = getManagedDataAccountService().onChanged(() => {
    const next = selectedDevinQuotaAccount()
    if (next !== selected) {
      selected = next
      clear()
    }
  })
  getAppEnvironment().onWillQuit(unsubscribe)
}
