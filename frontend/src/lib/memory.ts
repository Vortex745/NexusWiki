import { useCallback } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"

import {
  fetchMemoryProfile,
  resetMemoryProfile,
  saveMemoryProfile,
  type MemorySections,
  type ServerMemoryProfile,
} from "./api"

/**
 * Long-term memory (2026-10-30): the browser does NOT own the profile. It is
 * one account-level row on the server; this module mirrors it for the UI.
 * The old browser-owned record list is purged once on load.
 */
export interface MemoryProfileView extends MemorySections {
  updatedAt: string | null
}

const EMPTY_PROFILE: MemoryProfileView = {
  workBackground: "",
  personalBackground: "",
  recentActivity: "",
  updatedAt: null,
}

const LEGACY_STORAGE_KEY = "kefu_rag_memories"
const MEMORY_PROFILE_QUERY_KEY = ["memory-profile"] as const

let legacyPurged = false

function purgeLegacyMemoryStorage() {
  if (legacyPurged || typeof localStorage === "undefined") return
  legacyPurged = true
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // Storage may be blocked; nothing depends on it anymore.
  }
}

function fromServer(profile: ServerMemoryProfile): MemoryProfileView {
  return {
    workBackground: profile.workBackground,
    personalBackground: profile.personalBackground,
    recentActivity: profile.recentActivity,
    updatedAt: profile.updatedAt,
  }
}

export function formatMemoryUpdatedAt(isoString?: string | null): string {
  if (!isoString) return ""
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return ""
  const time = `${date.getHours().toString().padStart(2, "0")}:${date
    .getMinutes()
    .toString()
    .padStart(2, "0")}`
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
}

export function useMemoryProfile() {
  const queryClient = useQueryClient()
  const profileQuery = useQuery({
    queryKey: MEMORY_PROFILE_QUERY_KEY,
    queryFn: async () => {
      purgeLegacyMemoryStorage()
      const server = await fetchMemoryProfile()
      return fromServer(server)
    },
    staleTime: 0,
    retry: false,
  })

  const refresh = useCallback(async () => {
    await queryClient.refetchQueries({ queryKey: MEMORY_PROFILE_QUERY_KEY })
  }, [queryClient])

  const save = useCallback(
    async (sections: Partial<MemorySections>) => {
      const updated = await saveMemoryProfile(sections)
      queryClient.setQueryData(MEMORY_PROFILE_QUERY_KEY, fromServer(updated))
    },
    [queryClient],
  )

  const reset = useCallback(async () => {
    await resetMemoryProfile()
    queryClient.setQueryData(MEMORY_PROFILE_QUERY_KEY, EMPTY_PROFILE)
  }, [queryClient])

  return {
    profile: profileQuery.data ?? EMPTY_PROFILE,
    loaded: !profileQuery.isPending,
    failed: profileQuery.isError,
    refresh,
    save,
    reset,
  }
}
