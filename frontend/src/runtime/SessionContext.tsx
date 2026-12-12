import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"

import {
  fetchAuthConfig,
  fetchSession,
  setAccessToken,
  setUnauthorizedHandler,
  signIn as requestSignIn,
  type AuthConfigPayload,
  type SessionPayload,
} from "../lib/api"

/**
 * Ticket 01 (IAM-01): the server-resolved identity.
 *
 * The browser never decides its own role — it asks `GET /api/session` and
 * renders what the server reports. The state machine below therefore has one
 * rule: without a server-confirmed session there is no application UI.
 *
 * In single-tenant mode the session resolves without a token, so the sign-in
 * screen never appears and the legacy path behaves exactly as before.
 */
export type SessionState =
  | { status: "loading" }
  | { status: "anonymous"; authConfig: AuthConfigPayload }
  | { status: "signed-in"; session: SessionPayload }
  | { status: "error"; message: string }

export interface SessionApi {
  state: SessionState
  signIn(id: string, password: string): Promise<void>
  signOut(): void
  /** Re-read /api/session after a workspace setting changed. */
  refresh(): Promise<void>
}

interface SessionStore {
  getSnapshot(): SessionState
  subscribe(listener: () => void): () => void
  signIn(id: string, password: string): Promise<void>
  signOut(): void
  refresh(): Promise<void>
}

function createSessionStore(
  notifyChange: () => ((state: SessionState) => void) | undefined,
): SessionStore {
  let state: SessionState = { status: "loading" }
  let loadSeq = 0
  let started = false
  const listeners = new Set<() => void>()

  const emit = (next: SessionState) => {
    state = next
    notifyChange()?.(next)
    for (const listener of listeners) listener()
  }

  const load = async () => {
    const seq = ++loadSeq
    try {
      const session = await fetchSession()
      if (seq !== loadSeq) return
      if (session) {
        emit({ status: "signed-in", session })
        return
      }
      const authConfig = await fetchAuthConfig()
      if (seq !== loadSeq) return
      emit(
        authConfig.demoAuth
          ? { status: "anonymous", authConfig }
          : { status: "error", message: "服务器要求身份认证，但未启用本地登录" },
      )
    } catch (error) {
      if (seq !== loadSeq) return
      emit({
        status: "error",
        message: error instanceof Error ? error.message : "身份读取失败",
      })
    }
  }

  const signIn = async (id: string, password: string) => {
    await requestSignIn(id, password)
    await load()
  }

  const signOut = () => {
    setAccessToken(null)
    void load()
  }

  const subscribe = (listener: () => void) => {
    const wasEmpty = listeners.size === 0
    listeners.add(listener)
    if (wasEmpty) {
      // A rejected token means the session is gone — drop it and re-resolve
      // rather than leaving the UI in a signed-in state the server no longer
      // honours.
      setUnauthorizedHandler(() => {
        setAccessToken(null)
        void load()
      })
      if (!started) {
        started = true
        void load()
      }
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) {
        setUnauthorizedHandler(null)
      }
    }
  }

  return {
    getSnapshot: () => state,
    subscribe,
    signIn,
    signOut,
    refresh: load,
  }
}

const SessionContext = createContext<SessionApi | null>(null)

export function SessionProvider({
  children,
  onStateChange,
}: {
  children: React.ReactNode
  onStateChange?: (state: SessionState) => void
}) {
  const onStateChangeRef = useRef(onStateChange)
  onStateChangeRef.current = onStateChange
  const [store] = useState(() => createSessionStore(() => onStateChangeRef.current))
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  )

  const value = useMemo<SessionApi>(
    () => ({
      state,
      signIn: store.signIn,
      signOut: store.signOut,
      refresh: store.refresh,
    }),
    [state, store],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionApi {
  const value = useContext(SessionContext)
  if (!value) throw new Error("useSession must be used inside <SessionProvider>")
  return value
}

/** Convenience for components that only render when a session exists. */
export function useSignedInSession(): SessionPayload | null {
  const { state } = useSession()
  return state.status === "signed-in" ? state.session : null
}
