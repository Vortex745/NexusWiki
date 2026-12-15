import type OpenAI from "openai"
import type { PageIndexNode } from "../../types"
import { isIntroNode, type MutableTreeNode } from "./tree_optimize"

export const DEFAULT_SMALL_NODE_TOKENS = 200
export const DEFAULT_SUMMARY_MAX_WORDS = 150
export const DEFAULT_SUMMARY_CONCURRENCY = 8
const SUMMARY_INTRO_MAX_PAGES = 3
const FALLBACK_SUMMARY_CHARS = 240
const MAX_RAW_LEAF_CHARS = 1200
const MAX_LEAF_PROMPT_CHARS = 16_000

export interface PageIndexChatTarget {
  client: OpenAI
  model: string
}

export type PageIndexChatResolver = (tenantId?: string) => PageIndexChatTarget | null

let configuredChatResolver: PageIndexChatResolver | undefined

export function configurePageIndexChatResolver(
  resolver: PageIndexChatResolver | undefined
): void {
  configuredChatResolver = resolver
}

export function resolvePageIndexChat(tenantId?: string): PageIndexChatTarget | null {
  if (!configuredChatResolver) return null
  return configuredChatResolver(tenantId)
}

export interface SummarizeTreeOptions {
  chat?: PageIndexChatTarget | null
  tenantId?: string
  smallNodeTokens?: number
  maxWords?: number
  concurrency?: number
  signal?: AbortSignal
}

export interface SummarizeTreeStats {
  totalNodes: number
  rawLeafCount: number
  llmSuccessCount: number
  excerptFallbackCount: number
  llmAttemptCount: number
  llmErrorCount: number
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjkCount = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length
  const rest = text.length - cjkCount
  return Math.ceil(cjkCount * 1.5 + rest / 4)
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === "AbortError" || error.name === "APIUserAbortError"
}

function parseJsonObject(reply: string): Record<string, unknown> | null {
  if (!reply || !reply.trim()) return null
  let text = reply.trim()
  if (text.includes("```")) {
    text = text.replace(/^[\s\S]*?```(?:json)?\s*/i, "").split("```")[0] ?? ""
  }
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end <= start) return null
  const slice = text.slice(start, end + 1)
  const collapsed = slice.replace(/\s+/g, " ")
  const candidates = [slice, collapsed, collapsed.replace(/,]/g, "]").replace(/,}/g, "}")]
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      continue
    }
  }
  return null
}

function stringifyScalar(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

export function parseSummaryReply(reply: string): string {
  if (!reply || !reply.trim()) return ""
  const parsed = parseJsonObject(reply)
  if (parsed && "summary" in parsed) {
    const raw = parsed.summary
    if (Array.isArray(raw)) {
      return raw.map((item) => stringifyScalar(item).trim()).filter(Boolean).join(" ")
    }
    return stringifyScalar(raw).trim()
  }
  return reply.trim()
}

export function parseTitleReply(reply: string): string {
  const parsed = parseJsonObject(reply)
  if (!parsed || !("title" in parsed)) return ""
  const raw = parsed.title
  if (Array.isArray(raw)) {
    return raw.map((item) => stringifyScalar(item).trim()).filter(Boolean).join(" ")
  }
  return stringifyScalar(raw).replace(/\s+/g, " ").trim()
}

function fallbackSummary(node: MutableTreeNode, leafText: string): string {
  if (node.nodes.length > 0) {
    const childSummary = node.nodes
      .map((child) => child.title.trim())
      .filter(Boolean)
      .join("; ")
    if (childSummary) return childSummary.slice(0, FALLBACK_SUMMARY_CHARS)
  }
  const compact = leafText.replace(/\s+/g, " ").trim()
  if (compact) return compact.slice(0, FALLBACK_SUMMARY_CHARS)
  if (node.keyItems && node.keyItems.length > 0) {
    return node.keyItems.join("; ").slice(0, FALLBACK_SUMMARY_CHARS)
  }
  return node.title.slice(0, FALLBACK_SUMMARY_CHARS)
}

function openingTextForParent(node: MutableTreeNode, pageTexts: readonly string[]): string {
  if (node.nodes.length === 0) return ""
  const firstChild = node.nodes[0]
  if (isIntroNode(node, firstChild)) return ""
  if (
    node.startIndex !== null &&
    firstChild.startIndex !== null &&
    firstChild.startIndex > node.startIndex &&
    pageTexts.length > 0
  ) {
    const end = Math.min(
      firstChild.startIndex - 1,
      node.startIndex + SUMMARY_INTRO_MAX_PAGES - 1,
      pageTexts.length
    )
    const parts: string[] = []
    for (let p = node.startIndex; p <= end; p += 1) {
      if (pageTexts[p - 1]?.trim()) parts.push(pageTexts[p - 1].trim())
    }
    if (parts.length > 0) return parts.join("\n\n").slice(0, MAX_LEAF_PROMPT_CHARS / 2)
  }
  return (node.text ?? "").trim().slice(0, 2000)
}

class PriorityGate {
  private free: number
  private seq = 0
  private waiters: Array<{ priority: number; seq: number; resolve: () => void }> = []

  constructor(permits: number) {
    this.free = Math.max(1, permits)
  }

  async run<T>(priority: number, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await this.acquire(priority, signal)
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      this.release()
    }
  }

  private acquire(priority: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException("The operation was aborted", "AbortError")
      )
    }
    if (this.free > 0 && this.waiters.length === 0) {
      this.free -= 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        priority,
        seq: this.seq++,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort)
          resolve()
        },
      }
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(signal?.reason ?? new DOMException("The operation was aborted", "AbortError"))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.waiters.push(waiter)
      this.waiters.sort((a, b) =>
        b.priority !== a.priority ? b.priority - a.priority : a.seq - b.seq
      )
    })
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) {
      next.resolve()
      return
    }
    this.free += 1
  }
}

export async function summarizeMutableTree(
  roots: MutableTreeNode[],
  pageTexts: readonly string[],
  options: SummarizeTreeOptions = {}
): Promise<SummarizeTreeStats> {
  const stats: SummarizeTreeStats = {
    totalNodes: 0,
    rawLeafCount: 0,
    llmSuccessCount: 0,
    excerptFallbackCount: 0,
    llmAttemptCount: 0,
    llmErrorCount: 0,
  }
  if (roots.length === 0) return stats

  const chat = options.chat !== undefined ? options.chat : resolvePageIndexChat(options.tenantId)
  const smallNodeTokens = options.smallNodeTokens ?? DEFAULT_SMALL_NODE_TOKENS
  const maxWords = options.maxWords ?? DEFAULT_SUMMARY_MAX_WORDS
  const concurrency = options.concurrency ?? DEFAULT_SUMMARY_CONCURRENCY
  const signal = options.signal
  const gate = new PriorityGate(concurrency)

  const askModel = async (prompt: string, depth: number): Promise<string> => {
    if (!chat) return ""
    return gate.run(depth, signal, async () => {
      stats.llmAttemptCount += 1
      const response = await chat.client.chat.completions.create(
        {
          model: chat.model,
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
        },
        signal ? { signal } : undefined
      )
      return response.choices?.[0]?.message?.content ?? ""
    })
  }

  const summarizeLeaf = async (node: MutableTreeNode, depth: number): Promise<void> => {
    const rawText = (node.text ?? "").trim()
    if (rawText && estimateTokens(rawText) < smallNodeTokens) {
      node.summary = rawText.replace(/\s+/g, " ").slice(0, MAX_RAW_LEAF_CHARS)
      node.summaryKind = "raw_leaf"
      stats.rawLeafCount += 1
      return
    }
    if (!chat || !rawText) {
      node.summary = fallbackSummary(node, rawText)
      node.summaryKind = "excerpt"
      stats.excerptFallbackCount += 1
      return
    }

    const retitle = Boolean(node.samePageMerged)
    const titles = (node.keyItems ?? []).join("; ")
    const askTitle = retitle
      ? `\nThe text is one page holding several short sections: ${titles}. Also return a short title, at most 12 words, naming what the whole page covers.`
      : ""
    const titleField = retitle
      ? '\n  "title": "<a short title naming what the whole page covers>",'
      : ""
    const boundedText = rawText.slice(0, MAX_LEAF_PROMPT_CHARS)
    const prompt = `You are given a text section from a document.
Generate a concise description of everything covered in the text, preserving key terms, rules, numbers, and exceptions within ${maxWords} words.${askTitle}

Given Text:
${boundedText}

Reply strictly in JSON:
{${titleField}
  "summary": "<concise description covering all main points>"
}`

    try {
      const reply = await askModel(prompt, depth)
      if (retitle) {
        const rewritten = parseTitleReply(reply)
        if (rewritten) node.title = rewritten
      }
      const summary = parseSummaryReply(reply)
      if (summary) {
        node.summary = summary
        node.summaryKind = "llm"
        stats.llmSuccessCount += 1
        return
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      stats.llmErrorCount += 1
    }

    node.summary = fallbackSummary(node, rawText)
    node.summaryKind = "excerpt"
    stats.excerptFallbackCount += 1
  }

  const summarizeParent = async (node: MutableTreeNode, depth: number): Promise<void> => {
    if (!chat) {
      node.summary = fallbackSummary(node, "")
      node.summaryKind = "excerpt"
      stats.excerptFallbackCount += 1
      return
    }

    const intro = openingTextForParent(node, pageTexts)
    const listing = JSON.stringify(
      node.nodes.map((child) => ({
        title: child.title,
        summary: child.summary,
      }))
    )
    const prompt = `You are given a section of a document: its opening text (possibly empty) and the titles and summaries of its subsections.
Generate a concise description of everything covered in the whole section, preserving key topics and rules within ${maxWords} words.

Section Title: ${node.title}

Opening Text: ${intro}

Subsection Titles and Summaries: ${listing}

Reply strictly in JSON:
{
  "summary": "<concise description of the whole section>"
}`

    try {
      const reply = await askModel(prompt, depth)
      const summary = parseSummaryReply(reply)
      if (summary) {
        node.summary = summary
        node.summaryKind = "llm"
        stats.llmSuccessCount += 1
        return
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      stats.llmErrorCount += 1
    }

    node.summary = fallbackSummary(node, "")
    node.summaryKind = "excerpt"
    stats.excerptFallbackCount += 1
  }

  const visit = async (node: MutableTreeNode, depth: number): Promise<void> => {
    signal?.throwIfAborted()
    stats.totalNodes += 1
    if (node.nodes.length > 0) {
      await Promise.all(node.nodes.map((child) => visit(child, depth + 1)))
      await summarizeParent(node, depth)
    } else {
      await summarizeLeaf(node, depth)
    }
    delete node.samePageMerged
  }

  await Promise.all(roots.map((root) => visit(root, 1)))
  return stats
}

export function applySummariesToNodes(
  roots: readonly MutableTreeNode[],
  nodes: PageIndexNode[]
): PageIndexNode[] {
  const byId = new Map<string, MutableTreeNode>()
  const walk = (list: readonly MutableTreeNode[]): void => {
    for (const item of list) {
      if (item.nodeId) byId.set(item.nodeId, item)
      if (item.nodes.length > 0) walk(item.nodes)
    }
  }
  walk(roots)

  return nodes.map((node) => {
    const src = byId.get(node.nodeId)
    if (!src) return node
    return {
      ...node,
      title: src.title,
      sectionPath: src.sectionPath.length > 0 ? [...src.sectionPath] : node.sectionPath,
      summary: src.summary || node.summary,
      summaryKind: src.summaryKind ?? node.summaryKind,
    }
  })
}
