import { createContext, useContext } from 'react'

/** The dock's usage-limit card is showing; `autoResumes` while Orca will continue the chat itself. */
export type NativeChatUsageLimitShown = { autoResumes: boolean }

const NativeChatUsageLimitShownContext = createContext<NativeChatUsageLimitShown | null>(null)

export const NativeChatUsageLimitShownProvider = NativeChatUsageLimitShownContext.Provider

export function useNativeChatUsageLimitShown(): NativeChatUsageLimitShown | null {
  return useContext(NativeChatUsageLimitShownContext)
}
