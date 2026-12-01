import { expect, it } from 'vitest'
import { structuredQueueResumeHeldByUsageLimit } from './structured-agent-session-queue-resume-guard'
import { usageLimitInForce } from '../recovery/structured-agent-session-usage-limit-in-force'
import type { HostUsageLimitCut } from '../recovery/structured-agent-session-usage-limit-chain'

const NOW = 1_800_000_000_000
const cut = (resetsAt?: number): HostUsageLimitCut => ({
  turnItemId: 'limited-turn',
  chain: 0,
  turnEndedAt: NOW - 1_000,
  ...(resetsAt === undefined ? {} : { resetsAt })
})
const limitPause = { reason: 'failed' as const, since: { epoch: 'e', sequence: 10 } }

/** The journal reads the guard makes, in order: each cut read takes the next of `cuts`. */
function journal(cuts: (HostUsageLimitCut | null)[], pending: { acceptedSequence: number }[] = []) {
  let read = 0
  const fake = {
    reads: {
      usageLimitCut: async () => cuts[Math.min(read++, cuts.length - 1)] ?? null,
      pendingSubmissions: async () =>
        pending.map((p) => ({ dispatchState: 'pending' as const, ...p }))
    },
    queuedMessages: { pauses: async () => [limitPause] }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the guard reads only these journal members.
  return fake as unknown as Parameters<typeof structuredQueueResumeHeldByUsageLimit>[0]
}
const limit = (inForce: boolean, settled = true) => ({
  inForce: async () => inForce,
  settled: () => settled
})

it('leaves the pause to a send on its way even while that send hides the cut', async () => {
  const held = await structuredQueueResumeHeldByUsageLimit(
    journal([null, null], [{ acceptedSequence: 11 }]),
    's',
    limit(false)
  )
  expect(held).toBe(true)
  // A send from before the pause began lifts nothing, so it does not hold Resume.
  expect(
    await structuredQueueResumeHeldByUsageLimit(
      journal([null, null], [{ acceptedSequence: 9 }]),
      's',
      limit(false)
    )
  ).toBe(false)
})

it('refuses at the write boundary when the cut or its account moved after the decision', async () => {
  const stays = cut(NOW - 1)
  expect(
    await structuredQueueResumeHeldByUsageLimit(journal([stays, cut(NOW + 1)]), 's', limit(false))
  ).toBe(true)
  expect(
    await structuredQueueResumeHeldByUsageLimit(journal([stays, stays]), 's', limit(false, false))
  ).toBe(true)
  expect(
    await structuredQueueResumeHeldByUsageLimit(journal([stays, stays]), 's', limit(false))
  ).toBe(false)
  expect(
    await structuredQueueResumeHeldByUsageLimit(journal([stays, stays]), 's', limit(true))
  ).toBe(true)
})

function holds(settledAfterAttribute: boolean) {
  let attributed = false
  return {
    bindingHolds: () => attributed && settledAfterAttribute,
    attributionBinding: () => undefined,
    attribute: async () => {
      attributed = true
    },
    withSwitchReset: <T>(_id: string, read: T) => read,
    verdict: (_id: string, limited: { resetsAt: number }) => ({
      resetsAt: limited.resetsAt,
      unknownReset: false,
      awaitingReading: false,
      awaitingRoom: false,
      releasedByRoom: false
    })
  }
}

it('holds on unsettled attribution, but never on a genuinely unknown reset', async () => {
  const host = { store: { getRecord: () => null } }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fake holds ignore the host.
  const anyHost = host as unknown as Parameters<typeof usageLimitInForce>[1]
  const now = () => NOW
  expect(await usageLimitInForce(holds(false), anyHost, 's', cut(), now)).toBe(true)
  expect(await usageLimitInForce(holds(true), anyHost, 's', cut(), now)).toBe(false)
  expect(await usageLimitInForce(holds(true), anyHost, 's', cut(NOW + 1), now)).toBe(true)
  // The boundary is the reset itself, as Continue's.
  expect(await usageLimitInForce(holds(true), anyHost, 's', cut(NOW), now)).toBe(false)
})
