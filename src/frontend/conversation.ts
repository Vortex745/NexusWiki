/**
 * T56: Conversation interface — owns thread state, run projection,
 * persistence, and race handling for the chat UI.
 *
 * Expand phase: this module is introduced alongside the existing app.js
 * global state. app.js is NOT migrated yet — T57/T58 will migrate
 * thread state and SSE stream merge into this interface.
 *
 * Design rules (karpathy guidelines):
 * - No browser framework. Pure TypeScript, testable in node.
 * - Persistence is a seam: the Conversation takes a Storage adapter
 *   so tests can substitute in-memory storage.
 * - Trace event projection reuses the same logic that app.js uses today
 *   (normalizeTraceEvents / projectTraceEvents / mergeTraceEvent) —
 *   extracted verbatim to preserve behavior.
 */

import {
  RUN_MACHINE_ID,
  initialRunSnapshot,
  isRunActive,
  nextRunSnapshot,
  runPhaseOf,
  type RunEvent,
  type RunPhase,
  type RunSnapshot,
} from "./run-machine"

export type MessageRole = "user" | "assistant"
export type MessageStatus = "running" | "complete" | "error"

export interface TraceEvent {
  eventId: string
  sequence: number
  type: string
  stage?: string
  status?: string
  attempt?: number
  round?: number
  durationMs?: number
  data?: Record<string, unknown>
  result?: {
    status?: string
    /**
     * PL-01: the published reply of the terminal — for an unapproved knowledge
     * draft this is the safe terminal text, never the draft itself.
     */
    reply?: string
    references?: Reference[]
    /**
     * Ticket 31 (FAQ-01B): present only when the answer IS the stored
     * standard answer of a unique normalized FAQ exact match.
     */
    faq?: { entryId: string; version: number; question: string }
    /**
     * Ticket 33 (MEM-01B): the long-term memories recalled into this run's
     * prompts — informational trace, never a citation.
     */
    memoryUsed?: { ids: string[]; count: number }
  }
  runId?: string
}

export interface Reference {
  id: string
  title?: string
  source?: string
  excerpt?: string
  sectionPath?: string[]
  page?: number
  /**
   * Ticket 13 (DOC-02): the exact document version + chunk a citation points
   * at — the viewer opens that version from the citation path.
   */
  documentId?: string
  chunkId?: string
  image?: { assetPath?: string; captions?: string[] }
  /**
   * Ticket 22 (ATT-01): "attachment" marks a TEMPORARY citation from a
   * session attachment. It is not a knowledge-base document, so it is never
   * presented as one and never opened through the document viewer.
   * Ticket 31 (FAQ-01B): "faq" marks a STANDARD ANSWER citation from a
   * versioned FAQ entry — labeled as such, never opened as a document.
   * Ticket 36 (WEB-01): "web" marks WEB evidence with its own URL and fetch
   * time — labeled as web, never opened through the document viewer.
   */
  origin?: "attachment" | "faq" | "web"
  attachmentName?: string
  /** Ticket 31 (FAQ-01B): which FAQ entry version this citation carries. */
  faqEntryId?: string
  faqVersion?: number
  /** Ticket 36 (WEB-01): the page URL and server-side fetch time. */
  webUrl?: string
  webFetchedAt?: string
  [key: string]: unknown
}

export interface Message {
  id: string
  role: MessageRole
  content: string
  status: MessageStatus
  createdAt: string
  runId?: string
  sessionId?: string
  traceEvents: TraceEvent[]
  references: Reference[]
  traceStatus?: string
  prompt?: string
  /**
   * Ticket 31 (FAQ-01B): the FAQ entry/version this answer published
   * directly (unique normalized exact match). Absent for every other answer.
   */
  faq?: { entryId: string; version: number; question: string }
  /**
   * Ticket 33 (MEM-01B): how many long-term memories were recalled into the
   * run's prompts. Informational only — memory is never a citation.
   */
  memoryUsed?: { ids: string[]; count: number }
}

export interface Thread {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messages: Message[]
}

export interface PersistedState {
  threads: Thread[]
  activeThreadId: string
  streamEnabled: boolean
  sidebarCollapsed: boolean
}

/**
 * Storage seam — localStorage in production, in-memory Map in tests.
 */
export interface ConversationStorage {
  load(): PersistedState | null
  save(state: PersistedState): void
}

export interface AddUserMessageInput {
  content: string
  prompt?: string
}

export interface StartAssistantRunInput {
  runId: string
}

/**
 * T58: SSE stream merge — payload shape for one SSE `data:` chunk from /api/chat.
 * Conversation owns the merge logic; app.js owns fetch + ReadableStream.
 */
export interface SseEventData {
  done?: boolean
  sessionId?: string
  event?: TraceEvent
  token?: string
}

/**
 * T58: /chat/runs/:runId history payload — used to restore a previous run's
 * trace events after page reload.
 */
export interface RunHistory {
  sessionId?: string
  events?: TraceEvent[]
}

/**
 * T58: Non-stream /api/chat reply payload — used when streamEnabled is false.
 */
export interface CompleteReplyData {
  runId?: string
  sessionId?: string
  events?: TraceEvent[]
  references?: Reference[]
  status?: string
  reply?: string
  /** Ticket 31 (FAQ-01B): direct standard-answer hit, if any. */
  faq?: { entryId: string; version: number; question: string }
}

export interface ProcessSseEventResult {
  done: boolean
}

export interface ApplyCompleteReplyResult {
  ok: boolean
}

export interface Conversation {
  listThreads(): Thread[]
  getActiveThread(): Thread | null
  setActiveThread(threadId: string): void
  createThread(): Thread
  deleteThread(threadId: string): void
  renameThread(threadId: string, title: string): void

  /**
   * Drops `messageId` and everything after it when `inclusive` is true;
   * otherwise only the messages after it. Backs message editing (inclusive)
   * and regeneration (exclusive).
   */
  truncateMessages(threadId: string, messageId: string, inclusive: boolean): void

  addUserMessage(threadId: string, input: AddUserMessageInput): Message
  startAssistantRun(threadId: string, input: StartAssistantRunInput): Message
  appendAnswerDelta(message: Message, token: string): void
  mergeTraceEvent(message: Message, event: TraceEvent): void
  finalizeRun(message: Message, status: MessageStatus): void

  // T58: SSE stream merge + restore + status policy owned by Conversation.
  processSseEvent(message: Message, data: SseEventData): ProcessSseEventResult
  finalizeStreamRun(message: Message): void
  finalizeAbortedRun(message: Message): void
  finalizeConnectionError(message: Message, detail?: string): void
  applyRunHistory(message: Message, history: RunHistory): void
  applyCompleteReply(
    message: Message,
    data: CompleteReplyData,
    ok: boolean,
  ): ApplyCompleteReplyResult

  load(): PersistedState
  save(): void

  isRunning(): boolean
  startRun(context?: RunContext): void
  completeRun(): void
  cancelRun(): void
  requestCancelRun(): void

  getSidebarCollapsed(): boolean
  setSidebarCollapsed(collapsed: boolean): void
  getStreamEnabled(): boolean
  setStreamEnabled(enabled: boolean): void
}

const STORAGE_KEY = "kefu-rag-ui-state-v2"

function createId(prefix: string): string {
  const randomId =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${randomId}`
}

function createThreadInternal(now: () => Date): Thread {
  const iso = now().toISOString()
  return {
    id: createId("thread"),
    title: "新对话",
    createdAt: iso,
    updatedAt: iso,
    messages: [],
  }
}

/**
 * Persisted UI state outlives the schema that wrote it. Messages saved before
 * traceEvents/references existed (or by a partial write) arrive without those
 * arrays; spreading them later throws and takes the whole app down.
 */
function normalizePersistedMessage(source: unknown): Message | null {
  if (!source || typeof source !== "object") return null
  const message = source as Message
  if (typeof message.id !== "string" || message.id.length === 0) return null
  return {
    ...message,
    traceEvents: normalizeTraceEvents(message.traceEvents),
    references: Array.isArray(message.references) ? message.references : [],
  }
}

function normalizePersistedThread(source: unknown, now: Date): Thread | null {
  if (!source || typeof source !== "object") return null
  const thread = source as Thread
  if (typeof thread.id !== "string" || thread.id.length === 0) return null
  const iso = now.toISOString()
  return {
    ...thread,
    title: typeof thread.title === "string" ? thread.title : "新对话",
    createdAt: typeof thread.createdAt === "string" ? thread.createdAt : iso,
    updatedAt: typeof thread.updatedAt === "string" ? thread.updatedAt : iso,
    messages: Array.isArray(thread.messages)
      ? thread.messages
          .map(normalizePersistedMessage)
          .filter((message): message is Message => message !== null)
      : [],
  }
}

export function normalizeTraceEvents(events: TraceEvent[] | undefined): TraceEvent[] {
  if (!Array.isArray(events)) return []
  return events
    .filter(
      (event) =>
        event &&
        typeof event.eventId === "string" &&
        Number.isInteger(event.sequence) &&
        typeof event.type === "string",
    )
    .sort((left, right) => left.sequence - right.sequence)
}

export function projectTraceEvents(events: TraceEvent[]): TraceEvent[] {
  const projected: TraceEvent[] = []
  const indexes = new Map<string, number>()
  const normalized = normalizeTraceEvents(events)
  const terminal = [...normalized].reverse().find(({ type }) => type === "done")
  normalized
    .filter(({ type }) => type !== "answer_delta")
    .forEach((event) => {
      const key = `${event.stage}:${event.attempt || 1}:${event.round || 0}`
      const existingIndex = indexes.get(key)
      if (existingIndex === undefined) {
        indexes.set(key, projected.length)
        projected.push(event)
      } else {
        projected[existingIndex] = event
      }
    })
  if (!terminal) return projected
  return projected.map((event) =>
    event.status === "running"
      ? {
          ...event,
          status: terminal.status === "cancelled" ? "cancelled" : "failed",
          outputSummary: terminal.status === "cancelled" ? "cancelled" : "interrupted",
        }
      : event,
  )
}

/**
 * PL-01: transport success is not answer success. Only these business terminals
 * may carry draft facts into the visible bubble — for anything else the server
 * publishes safe terminal text, and the bubble must not read as a reliable
 * knowledge answer.
 */
const PUBLISHABLE_TERMINALS = new Set(["completed", "clarification_required"])

function isUnapprovedTerminal(status: unknown): boolean {
  // PL-01 AC03/AC04: cancelled is a non-answer too — the run ended without an
  // approved knowledge answer, and the server publishes 本次回答已取消。 for it.
  return (
    typeof status === "string" &&
    status.length > 0 &&
    !PUBLISHABLE_TERMINALS.has(status)
  )
}

export function mergeTraceEvent(message: Message, event: TraceEvent): void {
  if (!event || typeof event.eventId !== "string") return
  const byId = new Map((message.traceEvents || []).map((item) => [item.eventId, item]))
  byId.set(event.eventId, event)
  message.traceEvents = normalizeTraceEvents([...byId.values()])
  message.runId = event.runId || message.runId

  if (event.type === "done") {
    message.traceStatus = event.result?.status
    // PL-01 AC03: streaming publishes the same single safe terminal text as
    // JSON. Unapproved terminals carry no draft, so no fact text is appended.
    if (
      isUnapprovedTerminal(event.result?.status) &&
      typeof event.result?.reply === "string" &&
      event.result.reply.length > 0
    ) {
      message.content = event.result.reply
    }
    message.references = Array.isArray(event.result?.references)
      ? event.result.references
      : message.references
    // Ticket 31 (FAQ-01B): a direct FAQ hit labels the answer itself.
    message.faq = event.result?.faq ?? undefined
    // Ticket 33 (MEM-01B): the informational memory trace rides along.
    message.memoryUsed = event.result?.memoryUsed ?? undefined
  }
}

/**
 * T57: reference.js helpers absorbed into Conversation. These format
 * reference metadata for display — section path, page number, image asset URL.
 */
export function formatReferenceLocation(reference: Reference): string {
  const sectionPath = Array.isArray(reference?.sectionPath)
    ? reference.sectionPath.filter(
        (item) => typeof item === "string" && item.trim(),
      )
    : []
  const section = sectionPath.join(" / ")
  const page =
    Number.isInteger(reference?.page) && reference.page! > 0
      ? `第 ${reference.page} 页`
      : ""
  return [section, page].filter(Boolean).join(" · ")
}

export function assetUrl(reference: Reference, apiBase: string): string {
  const assetPath = reference?.image?.assetPath
  if (
    typeof assetPath !== "string" ||
    !/^[a-f0-9]{64}\.[a-z0-9]{1,10}$/.test(assetPath)
  ) {
    return ""
  }
  return `${String(apiBase).replace(/\/$/, "")}/assets/${assetPath}`
}

export class InMemoryConversationStorage implements ConversationStorage {
  private store = new Map<string, PersistedState>()

  load(): PersistedState | null {
    return this.store.get(STORAGE_KEY) ?? null
  }
  save(state: PersistedState): void {
    this.store.set(STORAGE_KEY, state)
  }
  clear(): void {
    this.store.clear()
  }
}

/**
 * LocalStorage-backed storage adapter — only used when window.localStorage
 * is available. In node tests, use InMemoryConversationStorage instead.
 */
export class LocalStorageConversationStorage implements ConversationStorage {
  private readonly key = STORAGE_KEY

  load(): PersistedState | null {
    try {
      const raw = (globalThis as { localStorage?: Storage }).localStorage?.getItem(this.key)
      if (!raw) return null
      return JSON.parse(raw) as PersistedState
    } catch {
      return null
    }
  }

  save(state: PersistedState): void {
    try {
      ;(globalThis as { localStorage?: Storage }).localStorage?.setItem(
        this.key,
        JSON.stringify(state),
      )
    } catch {
      // storage full or unavailable — caller may surface a toast
    }
  }
}

export interface RunContext {
  runId: string
  sessionId: string
}

export interface RunTransition {
  machineId: typeof RUN_MACHINE_ID
  event: RunEvent["type"]
  fromState: RunPhase
  toState: RunPhase
  occurredAt: string
  stateDurationMs: number
  runId: string | null
  sessionId: string | null
}

export interface ConversationOptions {
  storage?: ConversationStorage
  now?: () => Date
  onRunTransition?: (transition: RunTransition) => void
}

export class ConversationImpl implements Conversation {
  private threads: Thread[]
  private activeThreadId: string
  private streamEnabled: boolean
  private sidebarCollapsed: boolean
  private readonly storage: ConversationStorage
  private readonly now: () => Date
  private readonly onRunTransition?: (transition: RunTransition) => void
  private runSnapshot: RunSnapshot = initialRunSnapshot()
  private runContext: RunContext | null = null
  private runStateEnteredAt: number

  constructor(options: ConversationOptions = {}) {
    this.storage = options.storage ?? new InMemoryConversationStorage()
    this.now = options.now ?? (() => new Date())
    this.onRunTransition = options.onRunTransition
    this.runStateEnteredAt = this.now().getTime()
    const persisted = this.load()
    this.threads = persisted.threads
    this.activeThreadId = persisted.activeThreadId
    this.streamEnabled = persisted.streamEnabled
    this.sidebarCollapsed = persisted.sidebarCollapsed
    this.ensureActiveThread()
    // Persist the synthesized fallback state so callers can read it back
    // from storage immediately after construction.
    this.save()
  }

  listThreads(): Thread[] {
    return [...this.threads]
  }

  getActiveThread(): Thread | null {
    return this.threads.find((t) => t.id === this.activeThreadId) ?? null
  }

  setActiveThread(threadId: string): void {
    if (!this.threads.some((t) => t.id === threadId)) return
    this.activeThreadId = threadId
    this.save()
  }

  createThread(): Thread {
    const thread = createThreadInternal(this.now)
    this.threads.unshift(thread)
    this.activeThreadId = thread.id
    this.save()
    return thread
  }

  deleteThread(threadId: string): void {
    const index = this.threads.findIndex((t) => t.id === threadId)
    if (index === -1) return
    this.threads.splice(index, 1)
    if (threadId === this.activeThreadId) {
      const next = this.threads[0] ?? createThreadInternal(this.now)
      if (this.threads.length === 0) this.threads.push(next)
      this.activeThreadId = next.id
    }
    this.save()
  }

  renameThread(threadId: string, title: string): void {
    const thread = this.threads.find((t) => t.id === threadId)
    if (!thread) return
    const normalized = title.replace(/\s+/g, " ").trim()
    thread.title = normalized || "新对话"
    this.save()
  }

  truncateMessages(threadId: string, messageId: string, inclusive: boolean): void {
    const thread = this.threads.find((t) => t.id === threadId)
    if (!thread) return
    const index = thread.messages.findIndex((m) => m.id === messageId)
    if (index === -1) return
    thread.messages.splice(inclusive ? index : index + 1)
    thread.updatedAt = this.now().toISOString()
    this.save()
  }

  addUserMessage(threadId: string, input: AddUserMessageInput): Message {
    const thread = this.threads.find((t) => t.id === threadId)
    if (!thread) throw new Error(`thread ${threadId} not found`)
    const now = this.now().toISOString()
    const message: Message = {
      id: createId("message"),
      role: "user",
      content: input.content,
      status: "complete",
      createdAt: now,
      traceEvents: [],
      references: [],
    }
    if (input.prompt) message.prompt = input.prompt
    thread.messages.push(message)
    thread.updatedAt = now
    this.updateThreadTitle(thread, input.content)
    this.save()
    return message
  }

  startAssistantRun(threadId: string, input: StartAssistantRunInput): Message {
    const thread = this.threads.find((t) => t.id === threadId)
    if (!thread) throw new Error(`thread ${threadId} not found`)
    const now = this.now().toISOString()
    const message: Message = {
      id: createId("message"),
      role: "assistant",
      content: "",
      status: "running",
      createdAt: now,
      runId: input.runId,
      traceEvents: [],
      references: [],
    }
    thread.messages.push(message)
    thread.updatedAt = now
    this.save()
    return message
  }

  appendAnswerDelta(message: Message, token: string): void {
    message.content += token
  }

  mergeTraceEvent(message: Message, event: TraceEvent): void {
    mergeTraceEvent(message, event)
  }

  finalizeRun(message: Message, status: MessageStatus): void {
    message.status = status
  }

  /**
   * T58: SSE stream merge — owns the per-chunk merge logic. app.js only owns
   * fetch + ReadableStream parsing; this method handles sessionId/event/token
   * merge and done detection. Returns `{ done }` so app.js can break the loop.
   */
  processSseEvent(message: Message, data: SseEventData): ProcessSseEventResult {
    if (data && typeof data.sessionId === "string") message.sessionId = data.sessionId
    if (data && data.event) this.mergeTraceEvent(message, data.event)
    if (
      data &&
      data.event &&
      data.event.type === "answer_delta" &&
      typeof data.token === "string"
    ) {
      this.appendAnswerDelta(message, data.token)
    } else if (
      data &&
      !data.event &&
      !data.done &&
      typeof data.token === "string"
    ) {
      this.appendAnswerDelta(message, data.token)
    }
    return { done: data?.done === true }
  }

  /**
   * T58: Stream completion status policy. When the stream ends, decide the
   * final status and content fallback based on traceStatus.
   */
  finalizeStreamRun(message: Message): void {
    const failed =
      message.traceStatus === "provider_error" ||
      message.traceStatus === "invalid_citation"
    if (!message.content) {
      message.content = failed ? "处理请求时出现错误，请重试。" : "（回答内容为空）"
    }
    message.status =
      failed || isUnapprovedTerminal(message.traceStatus) ? "error" : "complete"
  }

  /**
   * T58: Abort status policy — user cancelled the run. Keep partial content;
   * fall back to "已停止生成。" only when no content was produced.
   */
  finalizeAbortedRun(message: Message): void {
    // A transport abort can race with an already received business terminal.
    if (message.traceEvents.some((event) => event.type === "done")) {
      this.finalizeStreamRun(message)
      return
    }
    message.traceStatus = "cancelled"
    if (!message.content) message.content = "已停止生成。"
    message.status = "complete"
  }

  /**
   * T58: Network/connection error status policy — surface a friendly error
   * message and mark the run as errored.
   */
  finalizeConnectionError(message: Message, detail?: string): void {
    // An HTTP refusal carries the server's own reason (e.g. a workspace with
    // no chat model configured); only a transport failure falls back to the
    // generic connection message.
    message.content = detail?.trim() || "连接服务器失败，请确认后端服务已启动后重试。"
    message.status = "error"
  }

  /**
   * T58: Restore a previous run's trace events from /chat/runs/:runId.
   * Owns normalization + done-event merge so app.js just hands off the JSON.
   */
  applyRunHistory(message: Message, history: RunHistory): void {
    if (!history) return
    if (typeof history.sessionId === "string") message.sessionId = history.sessionId
    message.traceEvents = normalizeTraceEvents(history.events)
    const done = [...message.traceEvents].reverse().find((event) => event.type === "done")
    if (done) this.mergeTraceEvent(message, done)
  }

  /**
   * T58: Non-stream reply merge + status policy. Owns runId/sessionId/
   * traceEvents/references/traceStatus/content/status. `ok` reflects
   * response.ok; status policy picks "error" or "complete" accordingly.
   */
  applyCompleteReply(
    message: Message,
    data: CompleteReplyData,
    ok: boolean,
  ): ApplyCompleteReplyResult {
    if (data && typeof data.runId === "string") message.runId = data.runId
    if (data && typeof data.sessionId === "string") message.sessionId = data.sessionId
    message.traceEvents = normalizeTraceEvents(data?.events)
    message.references = Array.isArray(data?.references) ? data.references : []
    message.traceStatus = data?.status
    message.faq = data?.faq ?? undefined
    if (!ok) {
      message.content = "处理请求时出现错误，请重试。"
      message.status = "error"
      return { ok: false }
    }
    message.content = typeof data?.reply === "string" ? data.reply : "（回答内容为空）"
    // PL-01 AC03/AC05: a payload without a business terminal keeps the existing
    // compatible display; a current-protocol terminal that did not approve the
    // draft is never presented as a completed reliable answer.
    message.status = isUnapprovedTerminal(data?.status) ? "error" : "complete"
    return { ok: true }
  }

  load(): PersistedState {
    const fallback = createThreadInternal(this.now)
    const fallbackState: PersistedState = {
      threads: [fallback],
      activeThreadId: fallback.id,
      streamEnabled: true,
      sidebarCollapsed: false,
    }
    const loaded = this.storage.load()
    if (!loaded) return fallbackState
    if (!Array.isArray(loaded.threads)) return fallbackState
    const threads = loaded.threads
      .map((thread) => normalizePersistedThread(thread, this.now()))
      .filter((thread): thread is Thread => thread !== null)
    if (threads.length === 0) return fallbackState
    const activeThreadExists = threads.some((t) => t.id === loaded.activeThreadId)
    return {
      threads,
      activeThreadId: activeThreadExists ? loaded.activeThreadId : threads[0].id,
      streamEnabled: loaded.streamEnabled !== false,
      sidebarCollapsed: loaded.sidebarCollapsed === true,
    }
  }

  save(): void {
    this.storage.save({
      threads: this.threads.map((thread) => ({
        ...thread,
        messages: thread.messages.map(({ prompt: _prompt, ...rest }) => rest),
      })),
      activeThreadId: this.activeThreadId,
      streamEnabled: this.streamEnabled,
      sidebarCollapsed: this.sidebarCollapsed,
    })
  }

  isRunning(): boolean {
    return isRunActive(this.runSnapshot)
  }

  startRun(context?: RunContext): void {
    this.dispatchRunEvent({ type: "START" }, context)
  }

  completeRun(): void {
    this.dispatchRunEvent({ type: "SETTLED" })
  }

  /** Legacy contract: release the run gate immediately. */
  cancelRun(): void {
    this.dispatchRunEvent({ type: "SETTLED" })
  }

  /** Record a cancel request; the gate stays held until the run settles. */
  requestCancelRun(): void {
    this.dispatchRunEvent({ type: "CANCEL_REQUESTED" })
  }

  private dispatchRunEvent(event: RunEvent, context?: RunContext): void {
    const previous = this.runSnapshot
    const next = nextRunSnapshot(previous, event)
    const fromState = runPhaseOf(previous)
    const toState = runPhaseOf(next)
    if (fromState === toState) return

    if (event.type === "START") this.runContext = context ?? null
    const occurredAt = this.now()
    const transition: RunTransition = {
      machineId: RUN_MACHINE_ID,
      event: event.type,
      fromState,
      toState,
      occurredAt: occurredAt.toISOString(),
      stateDurationMs: Math.max(0, occurredAt.getTime() - this.runStateEnteredAt),
      runId: this.runContext?.runId ?? null,
      sessionId: this.runContext?.sessionId ?? null,
    }

    this.runSnapshot = next
    this.runStateEnteredAt = occurredAt.getTime()
    this.onRunTransition?.(transition)
    if (toState === "idle") this.runContext = null
  }

  getStreamEnabled(): boolean {
    return this.streamEnabled
  }

  setStreamEnabled(enabled: boolean): void {
    this.streamEnabled = enabled
    this.save()
  }

  getSidebarCollapsed(): boolean {
    return this.sidebarCollapsed
  }

  setSidebarCollapsed(collapsed: boolean): void {
    this.sidebarCollapsed = collapsed
    this.save()
  }

  private ensureActiveThread(): void {
    if (!this.threads.some((t) => t.id === this.activeThreadId)) {
      const thread = createThreadInternal(this.now)
      this.threads.unshift(thread)
      this.activeThreadId = thread.id
    }
  }

  private updateThreadTitle(thread: Thread, content: string): void {
    if (thread.messages.filter((m) => m.role === "user").length !== 1) return
    const normalized = content.replace(/\s+/g, " ").trim()
    thread.title =
      normalized.length > 28 ? `${normalized.slice(0, 28)}…` : normalized || "新对话"
  }
}
