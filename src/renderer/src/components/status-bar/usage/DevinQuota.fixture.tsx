import { defineFixture } from '../../../component-fixtures/component-fixture'
import { useAppStore } from '@/store'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import type {
  DevinQuotaReading,
  ProviderRateLimits
} from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { UsagePercentageDisplay } from '../../../../../shared/agent-usage/display/usage-percentage-display'
import { UsageRosterPanel } from './UsageRosterPanel'
import { ProviderDetailsMenu } from './ProviderDetailsMenu'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'

const OBSERVED_AT = Date.UTC(2026, 10, 30, 8)
const PRO: DevinQuotaReading = {
  daily: {
    usedPercent: 35,
    windowMinutes: 1440,
    resetsAt: Date.UTC(2026, 11, 1, 8),
    resetDescription: null
  },
  weekly: {
    usedPercent: 12,
    windowMinutes: 10080,
    resetsAt: Date.UTC(2026, 11, 4, 8),
    resetDescription: null
  },
  updatedAt: OBSERVED_AT
}
const WEEKLY_ONLY: DevinQuotaReading = {
  daily: null,
  weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: null, resetDescription: null },
  updatedAt: OBSERVED_AT
}
const noop = (): void => {}
const EMPTY_PROVIDERS: ProviderRateLimits[] = []

function Panel({
  quota,
  providers = EMPTY_PROVIDERS
}: {
  quota?: DevinQuotaReading | null
  providers?: ProviderRateLimits[]
}) {
  const display = useAppStore((s) => s.usagePercentageDisplay)
  const mode = useAppStore((s) => s.statusBarUsageMode)
  const setMode = useAppStore((s) => s.setStatusBarUsageMode)
  return (
    <div className="h-[350px] bg-background p-3">
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Usage</DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          variant="picker"
          className="w-[440px] max-w-[calc(100vw-1rem)]"
        >
          <UsageRosterPanel
            providers={providers}
            renderRow={(p, row) => (
              <ProviderDetailsMenu
                provider={p}
                asSubmenu
                ariaLabel={p.provider}
                triggerContent={row}
              />
            )}
            otherAgents={['devin']}
            hasOwnerRoster
            devinQuota={quota}
            display={display}
            statusBarUsageMode={mode}
            onStatusBarUsageModeChange={setMode}
            isRefreshing={false}
            onRefresh={noop}
            onOpenProvider={noop}
            onSignIn={noop}
            canSignIn={() => false}
            onManageAccounts={noop}
            onUsageDetails={noop}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function fixture(quota?: DevinQuotaReading | null, display: UsagePercentageDisplay = 'used') {
  return defineFixture({
    width: 480,
    store: { usagePercentageDisplay: display, statusBarUsageMode: 'verbose' },
    render: () => <Panel quota={quota} />
  })
}

export const pro = fixture(PRO)
export const proRemaining = fixture(PRO, 'remaining')
export const weeklyOnly = fixture(WEEKLY_ONLY)
export const unavailable = fixture(null)
export const olderHost = fixture()

const antigravity: ProviderRateLimits = {
  provider: 'antigravity',
  status: 'ok',
  error: null,
  updatedAt: OBSERVED_AT,
  session: null,
  weekly: null,
  buckets: ['Gemini models', 'Claude and GPT models'].flatMap((group, i) => [
    {
      group,
      name: `${group} weekly`,
      usedPercent: i === 0 ? 37 : 50,
      windowMinutes: 10080,
      resetsAt: null,
      resetDescription: null
    },
    {
      group,
      name: `${group} 5h`,
      usedPercent: i === 0 ? 2 : 0,
      windowMinutes: 300,
      resetsAt: null,
      resetDescription: null
    }
  ])
}

export const compactRoster = defineFixture({
  width: 920,
  store: {
    settings: { ...getDefaultSettings('/tmp'), uiLanguage: 'zh' },
    usagePercentageDisplay: 'used',
    statusBarUsageMode: 'compact'
  },
  render: () => <Panel quota={PRO} providers={[antigravity]} />
})

// A local /usage capture is optional and lives outside version control.
const captures = import.meta.glob<DevinQuotaReading>(
  '../../../../../../.cache/fixtures/devin-quota-local-preview.json',
  { import: 'default', eager: true }
)
export const localSnapshot = fixture(Object.values(captures)[0])
