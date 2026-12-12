import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useNavigate } from "@tanstack/react-router"
import { QueryClientProvider, useQuery } from "@tanstack/react-query"

import { AppShell } from "./components/AppShell"
import { Alert } from "./components/arc/alert/alert"
import { Skeleton } from "./components/arc/skeleton/skeleton"
import { LoginScreen } from "./components/LoginScreen"
import { AssistantsDialog } from "./components/panels/AssistantsDialog"
import {
  DocumentViewerDialog,
  type DocumentViewTarget,
} from "./components/panels/DocumentViewerDialog"
import { ImportDialog } from "./components/panels/ImportDialog"
import { KnowledgeDialog } from "./components/panels/KnowledgeDialog"
import { MemoryDialog } from "./components/panels/MemoryDialog"
import { SagJevRequiredDialog } from "./components/panels/SagJevRequiredDialog"
import { SettingsDialog } from "./components/panels/SettingsDialog"
import type { Attachment } from "./components/thread/Thread"
import { Toast, type ToastMessage } from "./components/Toast"
import {
  conversationStore,
  useConversation,
} from "./conversation/useConversation"
import {
  listSessionAttachments,
  promoteSessionAttachment,
  removeSessionAttachment,
  uploadSessionAttachment,
  type SessionAttachmentPayload,
} from "./lib/api"
import { knowledgeStore } from "./runtime/knowledgeStore"
import { createQueryClient } from "./lib/queryClient"
import { useTheme } from "./lib/theme"
import { IMPORT_POLL_MS } from "./lib/constants"
import {
  AppShellProvider,
  type AppShellActions,
  type AppShellState,
} from "./runtime/AppShellContext"
import { MemoryProvider } from "./runtime/MemoryContext"
import { PromptComposerProvider } from "./runtime/PromptComposerContext"
import { ConversationRuntimeProvider } from "./runtime/ConversationRuntimeProvider"
import { SessionProvider, useSession, type SessionState } from "./runtime/SessionContext"

let motionInputSubscribers = 0
let motionInputTeardown: (() => void) | null = null

function subscribeMotionInput(listener: () => void): () => void {
  void listener
  if (motionInputSubscribers++ === 0 && typeof document !== "undefined") {
    const root = document.documentElement
    const previous = root.getAttribute("data-motion-input")
    const pointer = () => root.setAttribute("data-motion-input", "pointer")
    const keyboard = () => root.setAttribute("data-motion-input", "keyboard")
    keyboard()
    document.addEventListener("pointerdown", pointer, true)
    document.addEventListener("keydown", keyboard, true)
    motionInputTeardown = () => {
      document.removeEventListener("pointerdown", pointer, true)
      document.removeEventListener("keydown", keyboard, true)
      if (previous === null) root.removeAttribute("data-motion-input")
      else root.setAttribute("data-motion-input", previous)
    }
  }
  return () => {
    if (--motionInputSubscribers === 0) {
      motionInputTeardown?.()
      motionInputTeardown = null
    }
  }
}

const getStaticNull = () => null

export function AppProviders({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => createQueryClient())
  const previousIdentity = useRef<string>("loading")
  useSyncExternalStore(subscribeMotionInput, getStaticNull, getStaticNull)

  const handleSessionChange = useCallback(
    (next: SessionState) => {
      const identity = next.status === "signed-in" ? next.session.subjectId : next.status
      const jevConfigured = next.status === "signed-in" && next.session.jevConfigured === true
      if (previousIdentity.current !== identity || !jevConfigured) {
        conversationStore.resetRetrievalMode()
      }
      if (previousIdentity.current === identity) return
      previousIdentity.current = identity
      queryClient.clear()
    },
    [queryClient],
  )

  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider onStateChange={handleSessionChange}>
        <SessionBoundary>{children}</SessionBoundary>
      </SessionProvider>
    </QueryClientProvider>
  )
}

/**
 * Ticket 01 (IAM-01): the app only mounts once the server has confirmed who
 * the caller is. While the session is unresolved there is no application UI,
 * and an anonymous caller only ever sees the sign-in screen.
 */
function SessionBoundary({ children }: { children: React.ReactNode }) {
  const { state, signIn } = useSession()

  if (state.status === "loading") {
    return (
      <div className="grid min-h-dvh place-items-center bg-canvas">
        <div role="status" className="flex w-64 flex-col gap-3">
          <Skeleton lines={2} label="正在确认身份" />
          <p className="text-sm text-faint">正在确认身份…</p>
        </div>
      </div>
    )
  }

  if (state.status === "anonymous") {
    return <LoginScreen authConfig={state.authConfig} onSignIn={signIn} />
  }

  if (state.status === "error") {
    return (
      <div className="grid min-h-dvh place-items-center bg-canvas px-4">
        <Alert tone="danger" title="无法进入应用" className="max-w-sm">
          {state.message}
        </Alert>
      </div>
    )
  }

  return <MemoryProvider>{children}</MemoryProvider>
}

/** Ticket 22 (ATT-01): a server attachment row in the composer's chip shape. */
function toChipAttachment(attachment: SessionAttachmentPayload): Attachment {
  return {
    id: attachment.id,
    name: attachment.name,
    content: "",
    status: attachment.status,
    error: attachment.error,
    promoted: attachment.status === "promoted",
  }
}

export function ChatWorkspace() {
  const { isDark, toggleTheme } = useTheme()
  const navigate = useNavigate()
  const { state, refresh: refreshSession } = useSession()
  const canAdmin = state.status === "signed-in" && state.session.scopes.includes("admin")

  const { activeThreadId, messages } = useConversation()
  const latestAssistantId =
    [...messages].reverse().find((message) => message.role === "assistant")
      ?.id ?? null
  const latestAssistantIdRef = useRef(latestAssistantId)
  latestAssistantIdRef.current = latestAssistantId

  const [toast, setToast] = useState<ToastMessage | null>(null)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  // Ticket 08: import rows still owing an outcome — the sidebar 导入中 N badge.
  const [activeImportCount, setActiveImportCount] = useState(0)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sagWarningOpen, setSagWarningOpen] = useState(false)
  const [assistantsOpen, setAssistantsOpen] = useState(false)
  const [documentView, setDocumentView] = useState<{
    open: boolean
    target: DocumentViewTarget | null
  }>({
    open: false,
    target: null,
  })
  const [trace, setTrace] = useState<{
    open: boolean
    messageId: string | null
    forLatestId: string | null
  }>({
    open: false,
    messageId: null,
    forLatestId: null,
  })

  const showToast = useCallback(
    (text: string, tone: "success" | "error" = "success") =>
      setToast({ text, tone, key: Date.now() }),
    [],
  )
  const openTrace = useCallback((messageId: string) => {
    const currentLatest = latestAssistantIdRef.current
    setTrace((previous) => {
      const activePinned =
        previous.forLatestId === currentLatest ? previous.messageId : null
      return previous.open && activePinned === messageId
        ? { open: false, messageId: null, forLatestId: currentLatest }
        : { open: true, messageId, forLatestId: currentLatest }
    })
  }, [])
  const closeTrace = useCallback(
    () =>
      setTrace({
        open: false,
        messageId: null,
        forLatestId: latestAssistantIdRef.current,
      }),
    [],
  )
  const openMemory = useCallback(() => setMemoryOpen(true), [])
  const openImport = useCallback(() => setImportOpen(true), [])
  const openKnowledge = useCallback(() => setKnowledgeOpen(true), [])
  const openSettings = useCallback(() => setSettingsOpen(true), [])
  const openSagJevWarning = useCallback(() => setSagWarningOpen(true), [])
  const openAssistants = useCallback(() => setAssistantsOpen(true), [])
  const openAdmin = useCallback(() => void navigate({ to: "/admin" }), [navigate])
  const openDocument = useCallback(
    (target: DocumentViewTarget) => setDocumentView({ open: true, target }),
    [],
  )

  const shellActions = useMemo<AppShellActions & AppShellState>(
    () => ({
      activeImportCount,
      openTrace,
      openMemory,
      openImport,
      openKnowledge,
      openSettings,
      openSagJevWarning,
      openAssistants,
      openAdmin,
      openDocument,
      showToast,
    }),
    [
      activeImportCount,
      openTrace,
      openMemory,
      openImport,
      openKnowledge,
      openSettings,
      openSagJevWarning,
      openAssistants,
      openAdmin,
      openDocument,
      showToast,
    ],
  )

  const workspaceCallbacksRef = useRef({
    openSagJevWarning,
    refreshSession,
    showToast,
  })
  workspaceCallbacksRef.current = {
    openSagJevWarning,
    refreshSession,
    showToast,
  }
  const traceRestoredRef = useRef(false)
  const subscribeWorkspace = useCallback((listener: () => void) => {
    void listener
    conversationStore.onJevNotConfigured = () => {
      workspaceCallbacksRef.current.openSagJevWarning()
      void workspaceCallbacksRef.current.refreshSession()
    }
    conversationStore.onRequestRefused = (message) =>
      workspaceCallbacksRef.current.showToast(message, "error")
    if (!traceRestoredRef.current) {
      traceRestoredRef.current = true
      void conversationStore.restoreTraceHistories()
    }
    return () => {
      conversationStore.onJevNotConfigured = undefined
      conversationStore.onRequestRefused = undefined
    }
  }, [])
  useSyncExternalStore(subscribeWorkspace, getStaticNull, getStaticNull)

  const traceMessageId =
    trace.forLatestId === latestAssistantId ? trace.messageId : null

  // Ticket 22 (ATT-01): attachments are SERVER-owned rows of the current
  // conversation. Polling runs only while any row is still parsing.
  const attachmentsQuery = useQuery({
    queryKey: ["session-attachments", activeThreadId],
    enabled: Boolean(activeThreadId),
    queryFn: async () => {
      const payload = await listSessionAttachments(activeThreadId!)
      return payload.attachments.map(toChipAttachment)
    },
    refetchInterval: (query) =>
      query.state.data?.some((attachment) => attachment.status === "parsing")
        ? IMPORT_POLL_MS
        : false,
    staleTime: 0,
    retry: false,
  })
  const attachments = activeThreadId ? (attachmentsQuery.data ?? []) : []

  const refreshAttachments = useCallback(async () => {
    if (!activeThreadId) return
    await attachmentsQuery.refetch()
  }, [activeThreadId, attachmentsQuery])

  // Ticket 33 (MEM-01B): the prompt carries ONLY what the user typed —
  // long-term memories are recalled SERVER-side now (owner-scoped, traceable,
  // disableable per run), so the client no longer pastes them into the message.
  const composePrompt = useCallback((displayText: string) => displayText, [])

  const handleAddAttachment = useCallback(
    async (file: File) => {
      const sessionId = conversationStore.getActiveThread()?.id
      if (!sessionId) {
        showToast("请先开始一个对话", "error")
        return
      }
      try {
        await uploadSessionAttachment(sessionId, file)
        await refreshAttachments()
        showToast(`已添加附件「${file.name}」`)
      } catch (error) {
        showToast(
          error instanceof Error ? error.message : "附件上传失败",
          "error",
        )
      }
    },
    [refreshAttachments, showToast],
  )

  const handleRemoveAttachment = useCallback(
    async (id: string) => {
      const sessionId = conversationStore.getActiveThread()?.id
      if (!sessionId) return
      try {
        await removeSessionAttachment(sessionId, id)
      } catch (error) {
        showToast(error instanceof Error ? error.message : "移除附件失败")
      }
      await refreshAttachments()
    },
    [refreshAttachments, showToast],
  )

  /**
   * Promotion is explicit: it files the attachment into the knowledge base the
   * user has SELECTED in the workspace, through the normal ingestion rules.
   */
  const handlePromoteAttachment = useCallback(
    async (id: string) => {
      const sessionId = conversationStore.getActiveThread()?.id
      const target = knowledgeStore.getSnapshot().selectedIds[0]
      if (!sessionId) return
      if (!target) {
        showToast("请先在知识库面板中选择要提升到的知识库")
        return
      }
      try {
        await promoteSessionAttachment(sessionId, id, target)
        showToast("附件已提升到知识库")
      } catch (error) {
        showToast(error instanceof Error ? error.message : "提升失败")
      }
      await refreshAttachments()
    },
    [refreshAttachments, showToast],
  )

  return (
    <AppShellProvider value={shellActions}>
      <PromptComposerProvider value={composePrompt}>
        <ConversationRuntimeProvider>
          <AppShell
            isDark={isDark}
            onToggleTheme={toggleTheme}
            traceOpen={trace.open}
            traceMessageId={traceMessageId}
            onCloseTrace={closeTrace}
            attachmentsProps={{
              attachments,
              onAdd: handleAddAttachment,
              onRemove: handleRemoveAttachment,
              onPromote: handlePromoteAttachment,
            }}
          />
          <MemoryDialog
            open={memoryOpen}
            onClose={() => setMemoryOpen(false)}
          />
          <ImportDialog
            open={importOpen}
            onClose={() => setImportOpen(false)}
            onActiveCountChange={setActiveImportCount}
          />
          <KnowledgeDialog
            open={knowledgeOpen}
            onClose={() => setKnowledgeOpen(false)}
          />
          <SagJevRequiredDialog
            open={sagWarningOpen}
            onClose={() => setSagWarningOpen(false)}
            canAdmin={canAdmin}
            onOpenSettings={() => {
              setSagWarningOpen(false)
              openSettings()
            }}
          />
          <SettingsDialog
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
          />
          <AssistantsDialog
            open={assistantsOpen}
            onClose={() => setAssistantsOpen(false)}
          />
          <DocumentViewerDialog
            open={documentView.open}
            target={documentView.target}
            onClose={() =>
              setDocumentView((previous) => ({ ...previous, open: false }))
            }
          />
          <Toast toast={toast} />
        </ConversationRuntimeProvider>
      </PromptComposerProvider>
    </AppShellProvider>
  )
}
