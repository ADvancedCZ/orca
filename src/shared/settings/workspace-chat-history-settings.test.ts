import { expect, it } from 'vitest'
import { chatHistoryDeletionUpdates } from './workspace-chat-history-settings'

const both = {
  deleteOrcaChatsWithWorkspace: true,
  deleteAgentTranscriptsWithWorkspace: true,
  deleteChatHistoryWithWorkspace: true
}
const orcaOnly = {
  deleteOrcaChatsWithWorkspace: true,
  deleteAgentTranscriptsWithWorkspace: false,
  deleteChatHistoryWithWorkspace: false
}

it('keeps the parts a whole-settings write names, and follows an older client’s combined switch', () => {
  // Writing the current settings back changes nothing.
  expect(chatHistoryDeletionUpdates(orcaOnly, orcaOnly)).toEqual(orcaOnly)
  // An older client's switch sets both parts, alone or beside parts it echoed back stale.
  expect(chatHistoryDeletionUpdates(both, { deleteChatHistoryWithWorkspace: false })).toEqual({
    deleteOrcaChatsWithWorkspace: false,
    deleteAgentTranscriptsWithWorkspace: false,
    deleteChatHistoryWithWorkspace: false
  })
  expect(
    chatHistoryDeletionUpdates(orcaOnly, { ...orcaOnly, deleteChatHistoryWithWorkspace: true })
  ).toEqual(both)
  // One part changes alone; the combined switch mirrors "both on".
  expect(chatHistoryDeletionUpdates(both, { deleteAgentTranscriptsWithWorkspace: false })).toEqual(
    orcaOnly
  )
  expect(chatHistoryDeletionUpdates(orcaOnly, {})).toEqual({})
})

it('never re-enables transcript deletion across downgrade -> enable -> disable -> upgrade round trips', () => {
  // New build turns transcript deletion on (both parts true, legacy mirror true).
  const enabledOnNew = chatHistoryDeletionUpdates(orcaOnly, {
    deleteAgentTranscriptsWithWorkspace: true
  })
  expect(enabledOnNew).toEqual(both)

  // Downgraded build toggles the combined switch on, then off (leaving only the combined write).
  const reEnabledOnOld = chatHistoryDeletionUpdates(enabledOnNew, {
    deleteChatHistoryWithWorkspace: true
  })
  const disabledOnOld = chatHistoryDeletionUpdates(reEnabledOnOld, {
    deleteChatHistoryWithWorkspace: false
  })
  expect(disabledOnOld).toEqual({
    deleteOrcaChatsWithWorkspace: false,
    deleteAgentTranscriptsWithWorkspace: false,
    deleteChatHistoryWithWorkspace: false
  })

  // Upgrading back and writing the settings through keeps deletion off.
  expect(chatHistoryDeletionUpdates(disabledOnOld, disabledOnOld)).toEqual({
    deleteOrcaChatsWithWorkspace: false,
    deleteAgentTranscriptsWithWorkspace: false,
    deleteChatHistoryWithWorkspace: false
  })
})
