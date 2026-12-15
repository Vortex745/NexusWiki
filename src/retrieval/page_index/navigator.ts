import type OpenAI from "openai"
import type { PageIndexNode } from "../../types"
import {
  DEFAULT_OUTLINE_CHAR_BUDGET,
  formatCompactOutline,
} from "../../ingestion/page_index/outline_format"
import { parsePageIndexQuery } from "./query_parser"
import type {
  PageIndexEligibilityQuery,
  PageIndexNavigationResult,
  PageIndexPageRange,
  PageIndexReadStore,
} from "./types"

export const DEFAULT_SHORTLIST_DOC_LIMIT = 6
export const DEFAULT_NAVIGATION_OUTLINE_BUDGET = DEFAULT_OUTLINE_CHAR_BUDGET
export const DEFAULT_NAVIGATION_LLM_TIMEOUT_MS = 2_500
export const DEFAULT_NAVIGATION_LLM_MAX_TOKENS = 160
const MAX_LLM_PAGE_SPAN = 12

export interface NavigatePageIndexOptions {
  limit: number
  eligibility?: PageIndexEligibilityQuery
  chatClient?: OpenAI
  chatModel?: string
  allowLlm?: boolean
  llmTimeoutMs?: number
  llmMaxTokens?: number
  shortlistDocs?: number
  outlineCharBudget?: number
  signal?: AbortSignal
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
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function dedupeNodes(nodes: readonly PageIndexNode[], limit: number): PageIndexNode[] {
  const seen = new Set<string>()
  const out: PageIndexNode[] = []
  for (const node of nodes) {
    const key = `${node.documentId}\0${node.nodeId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(node)
    if (out.length >= limit) break
  }
  return out
}

function scoreNodeTokens(node: PageIndexNode, tokens: readonly string[]): number {
  const titleLower = node.title.toLowerCase()
  const keysLower = (node.keyItems ?? []).join(" ").toLowerCase()
  const summaryLower = node.summary.toLowerCase()
  let score = 0
  for (const token of tokens) {
    const needle = token.toLowerCase()
    if (!needle) continue
    if (titleLower.includes(needle)) score += 3
    if (keysLower.includes(needle)) score += 2
    if (summaryLower.includes(needle)) score += 1
  }
  return score
}

function collectChapterSubtreeMatches(
  store: PageIndexReadStore,
  chapterVariants: readonly string[],
  contentTokens: readonly string[],
  limit: number,
  eligibility?: PageIndexEligibilityQuery
): PageIndexNode[] {
  const anchors = store.findNodesByTokens!(chapterVariants, Math.max(limit, 8), eligibility)
  const matchedAnchors = anchors.filter((node) => {
    const titleLower = node.title.toLowerCase()
    return chapterVariants.some((variant) => titleLower.includes(variant.toLowerCase()))
  })
  if (matchedAnchors.length === 0) return []

  const docIds = [...new Set(matchedAnchors.map((node) => node.documentId))]
  const treeNodes = store.getTreesForDocuments!(docIds, eligibility)
  const byDoc = new Map<string, PageIndexNode[]>()
  for (const node of treeNodes) {
    const list = byDoc.get(node.documentId)
    if (list) list.push(node)
    else byDoc.set(node.documentId, [node])
  }

  const subtreeNodes: PageIndexNode[] = []
  const seenKey = new Set<string>()
  for (const anchor of matchedAnchors) {
    const docNodes = byDoc.get(anchor.documentId) ?? [anchor]
    const byId = new Map<string, PageIndexNode>(docNodes.map((n) => [n.nodeId, n]))
    const childrenByParent = new Map<string, PageIndexNode[]>()
    for (const node of docNodes) {
      if (!node.parentId) continue
      const list = childrenByParent.get(node.parentId)
      if (list) list.push(node)
      else childrenByParent.set(node.parentId, [node])
    }

    const queue: PageIndexNode[] = [byId.get(anchor.nodeId) ?? anchor]
    while (queue.length > 0) {
      const current = queue.shift()!
      const key = `${current.documentId}\0${current.nodeId}`
      if (seenKey.has(key)) continue
      seenKey.add(key)
      subtreeNodes.push(current)
      for (const childId of current.childIds) {
        const child = byId.get(childId)
        if (child) queue.push(child)
      }
      for (const child of childrenByParent.get(current.nodeId) ?? []) {
        queue.push(child)
      }
    }
  }

  const scored = subtreeNodes
    .map((node) => ({
      node,
      score: scoreNodeTokens(node, contentTokens),
      isLeaf: node.childIds.length === 0 ? 1 : 0,
      order: node.orderIndex ?? 0,
    }))
    .filter((entry) => entry.score > 0)

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.isLeaf - a.isLeaf ||
      a.node.documentId.localeCompare(b.node.documentId) ||
      a.order - b.order
  )
  return dedupeNodes(
    scored.map((entry) => entry.node),
    limit
  )
}

function buildMultiDocOutlinePrompt(
  docs: ReadonlyArray<{ documentId: string; title: string; nodes: PageIndexNode[] }>,
  charBudget: number
): {
  outlineText: string
  aliasToNode: Map<string, PageIndexNode>
  authorizedDocIds: Set<string>
  nodesByDoc: Map<string, PageIndexNode[]>
} {
  const aliasToNode = new Map<string, PageIndexNode>()
  const authorizedDocIds = new Set<string>()
  const nodesByDoc = new Map<string, PageIndexNode[]>()
  const blocks: string[] = []
  let aliasCursor = 0
  let usedChars = 0

  for (const doc of docs) {
    if (doc.nodes.length === 0) continue
    const formatted = formatCompactOutline(doc.nodes, {
      docLabel: `[DOC ${doc.documentId} | ${doc.title}]`,
      startAliasIndex: aliasCursor,
      includeSummary: true,
      maxSummaryChars: 100,
    })
    aliasCursor = formatted.nextAliasIndex

    const remaining = charBudget - usedChars
    if (remaining <= 120 && blocks.length > 0) break

    const header = `[DOC ${doc.documentId} | ${doc.title}]`
    const keptLines: string[] = [header]
    let blockChars = header.length
    const docKeptNodes: PageIndexNode[] = []

    for (const entry of formatted.lines) {
      const nextSize = entry.line.length + 1
      if (docKeptNodes.length > 0 && blockChars + nextSize > remaining) break
      keptLines.push(entry.line)
      blockChars += nextSize
      aliasToNode.set(entry.alias, entry.node)
      docKeptNodes.push(entry.node)
    }

    if (docKeptNodes.length > 0) {
      authorizedDocIds.add(doc.documentId)
      nodesByDoc.set(doc.documentId, docKeptNodes)
      blocks.push(keptLines.join("\n"))
      usedChars += blockChars + 2
    }
  }

  return {
    outlineText: blocks.join("\n\n"),
    aliasToNode,
    authorizedDocIds,
    nodesByDoc,
  }
}

export async function navigatePageIndex(
  store: PageIndexReadStore,
  queryText: string,
  options: NavigatePageIndexOptions
): Promise<PageIndexNavigationResult> {
  const { limit, eligibility, signal } = options
  if (limit <= 0) {
    return { tier: "tier3_fallback", nodes: [], pageRanges: [], llmCalled: false }
  }

  const supportsStructuredQueries =
    typeof store.findNodesByPages === "function" &&
    typeof store.findNodesByTokens === "function" &&
    typeof store.listEligibleDocuments === "function" &&
    typeof store.getTreesForDocuments === "function"

  if (!supportsStructuredQueries) {
    const nodes = store.searchNodes(queryText, limit, eligibility)
    return { tier: "legacy_stub", nodes, pageRanges: [], llmCalled: false }
  }

  const parsed = parsePageIndexQuery(queryText)

  if (parsed.tier === "tier1_pages") {
    let preferredDocIds: string[] | undefined
    if (parsed.contentTokens.length > 0) {
      const docs = store.listEligibleDocuments!(
        options.shortlistDocs ?? DEFAULT_SHORTLIST_DOC_LIMIT,
        eligibility,
        parsed.contentTokens
      )
      const matched = docs.filter((doc) => doc.tokenHits > 0).map((doc) => doc.documentId)
      if (matched.length > 0) preferredDocIds = matched
    }

    let nodes = store.findNodesByPages!(parsed.pages, limit, eligibility, preferredDocIds)
    if (nodes.length === 0 && preferredDocIds) {
      nodes = store.findNodesByPages!(parsed.pages, limit, eligibility)
    }
    if (nodes.length > 0) {
      const minPage = parsed.pages[0]
      const maxPage = parsed.pages[parsed.pages.length - 1]
      const pageRanges: PageIndexPageRange[] = [...new Set(nodes.map((n) => n.documentId))].map(
        (documentId) => ({
          documentId,
          pageStart: minPage,
          pageEnd: maxPage,
        })
      )
      return {
        tier: "tier1_pages",
        nodes: dedupeNodes(nodes, limit),
        pageRanges,
        llmCalled: false,
      }
    }
  }

  if (parsed.tier === "tier1_toc") {
    const docs = store.listEligibleDocuments!(
      options.shortlistDocs ?? DEFAULT_SHORTLIST_DOC_LIMIT,
      eligibility,
      parsed.contentTokens
    )
    if (docs.length > 0) {
      const allNodes = store.getTreesForDocuments!(
        docs.map((doc) => doc.documentId),
        eligibility
      )
      const topLevel = allNodes.filter((node) => node.parentId === null)
      const chosen = dedupeNodes(topLevel.length > 0 ? topLevel : allNodes, limit)
      if (chosen.length > 0) {
        return { tier: "tier1_toc", nodes: chosen, pageRanges: [], llmCalled: false }
      }
    }
  }

  if (parsed.tier === "tier1_chapter") {
    const chapterHits = store.findNodesByTokens!(
      parsed.chapterSearchVariants,
      limit,
      eligibility
    )
    const titleMatched = chapterHits.filter((node) => {
      const titleLower = node.title.toLowerCase()
      return parsed.chapterSearchVariants.some((variant) =>
        titleLower.includes(variant.toLowerCase())
      )
    })
    if (titleMatched.length > 0) {
      return {
        tier: "tier1_chapter",
        nodes: dedupeNodes(titleMatched, limit),
        pageRanges: [],
        llmCalled: false,
      }
    }
  }

  if (parsed.chapterSearchVariants.length > 0 && parsed.contentTokens.length > 0) {
    const focused = collectChapterSubtreeMatches(
      store,
      parsed.chapterSearchVariants,
      parsed.contentTokens,
      limit,
      eligibility
    )
    if (focused.length > 0) {
      return {
        tier: "tier1_chapter_focused",
        nodes: focused,
        pageRanges: [],
        llmCalled: false,
      }
    }
  }

  if (options.allowLlm !== false && options.chatClient && options.chatModel) {
    signal?.throwIfAborted()
    const shortlistTokens = [...parsed.chapterSearchVariants, ...parsed.contentTokens]
    const shortlist = store.listEligibleDocuments!(
      options.shortlistDocs ?? DEFAULT_SHORTLIST_DOC_LIMIT,
      eligibility,
      shortlistTokens
    )
    if (shortlist.length === 0) {
      return { tier: "tier2_llm", nodes: [], pageRanges: [], llmCalled: false }
    }

    const loadedNodes = store.getTreesForDocuments!(
      shortlist.map((doc) => doc.documentId),
      eligibility
    )
    const byDoc = new Map<string, PageIndexNode[]>()
    for (const node of loadedNodes) {
      const list = byDoc.get(node.documentId)
      if (list) list.push(node)
      else byDoc.set(node.documentId, [node])
    }

    const docEntries = shortlist.map((doc) => ({
      documentId: doc.documentId,
      title: doc.title,
      nodes: byDoc.get(doc.documentId) ?? [],
    }))
    const { outlineText, aliasToNode, authorizedDocIds, nodesByDoc } = buildMultiDocOutlinePrompt(
      docEntries,
      options.outlineCharBudget ?? DEFAULT_NAVIGATION_OUTLINE_BUDGET
    )

    if (outlineText && aliasToNode.size > 0) {
      const prompt = `You are a PageIndex document tree navigator.
Given the user query and compact document outlines below, select up to ${limit} most relevant section aliases (e.g. "N0003") that are most likely to contain the answer.
Rules:
- Only choose aliases or documentIds explicitly shown in the outlines below.
- Prefer specific leaf sections over broad chapters unless the question asks for a full overview.
- If nothing in the outlines is relevant, return {"selections": []}.

Query: ${queryText}

Document Outlines:
${outlineText}

Reply strictly in JSON:
{
  "selections": [
    {"alias": "N0000"}
  ]
}`

      const timeoutMs = options.llmTimeoutMs ?? DEFAULT_NAVIGATION_LLM_TIMEOUT_MS
      const maxTokens = options.llmMaxTokens ?? DEFAULT_NAVIGATION_LLM_MAX_TOKENS
      const callController = new AbortController()
      let timedOut = false
      const onParentAbort = () => callController.abort(signal?.reason)
      signal?.addEventListener("abort", onParentAbort, { once: true })
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              callController.abort(new Error("PageIndex navigation LLM soft timeout"))
            }, timeoutMs)
          : undefined

      try {
        const completion = await options.chatClient.chat.completions.create(
          {
            model: options.chatModel,
            messages: [{ role: "user", content: prompt }],
            temperature: 0,
            max_tokens: maxTokens,
          },
          { signal: callController.signal }
        )
        const reply = completion.choices?.[0]?.message?.content ?? ""
        const parsedReply = parseJsonObject(reply)
        const rawSelections = Array.isArray(parsedReply?.selections)
          ? parsedReply.selections
          : Array.isArray(parsedReply?.node_list)
            ? parsedReply.node_list.map((alias) => ({ alias }))
            : []

        const selectedNodes: PageIndexNode[] = []
        const selectedRanges: PageIndexPageRange[] = []

        for (const item of rawSelections) {
          if (selectedNodes.length + selectedRanges.length >= limit) break
          if (typeof item === "string") {
            const node = aliasToNode.get(item.trim())
            if (node) selectedNodes.push(node)
            continue
          }
          if (!item || typeof item !== "object") continue
          const rec = item as Record<string, unknown>
          if (typeof rec.alias === "string") {
            const node = aliasToNode.get(rec.alias.trim())
            if (node) {
              selectedNodes.push(node)
              continue
            }
          }
          if (typeof rec.nodeId === "string" && typeof rec.documentId === "string") {
            if (authorizedDocIds.has(rec.documentId)) {
              const matched = (nodesByDoc.get(rec.documentId) ?? []).find(
                (node) => node.nodeId === rec.nodeId
              )
              if (matched) {
                selectedNodes.push(matched)
                continue
              }
            }
          }
          if (
            typeof rec.documentId === "string" &&
            authorizedDocIds.has(rec.documentId) &&
            typeof rec.pageStart === "number" &&
            Number.isInteger(rec.pageStart) &&
            rec.pageStart >= 1
          ) {
            const pageStart = rec.pageStart
            const rawEnd =
              typeof rec.pageEnd === "number" && Number.isInteger(rec.pageEnd)
                ? rec.pageEnd
                : pageStart
            const pageEnd = Math.min(
              Math.max(pageStart, rawEnd),
              pageStart + MAX_LLM_PAGE_SPAN - 1
            )
            selectedRanges.push({
              documentId: rec.documentId,
              pageStart,
              pageEnd,
            })
            const overlapping = (nodesByDoc.get(rec.documentId) ?? []).filter(
              (node) =>
                node.pageStart !== null &&
                node.pageEnd !== null &&
                node.pageStart <= pageEnd &&
                node.pageEnd >= pageStart
            )
            for (const match of overlapping) {
              if (selectedNodes.length >= limit) break
              selectedNodes.push(match)
            }
          }
        }

        const deduped = dedupeNodes(selectedNodes, limit)
        if (deduped.length > 0 || selectedRanges.length > 0) {
          return {
            tier: "tier2_llm",
            nodes: deduped,
            pageRanges: selectedRanges,
            llmCalled: true,
          }
        }
        if (parsedReply && Array.isArray(parsedReply.selections)) {
          return {
            tier: "tier2_llm",
            nodes: [],
            pageRanges: [],
            llmCalled: true,
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        if (!timedOut && isAbortError(error)) throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener("abort", onParentAbort)
      }
    }
  }

  const fallbackTokens = [...parsed.chapterSearchVariants, ...parsed.contentTokens]
  if (fallbackTokens.length > 0) {
    const tokenHits = store.findNodesByTokens!(fallbackTokens, limit, eligibility)
    if (tokenHits.length > 0) {
      return {
        tier: "tier3_fallback",
        nodes: dedupeNodes(tokenHits, limit),
        pageRanges: [],
        llmCalled: false,
      }
    }
  }

  const legacyHits = store.searchNodes(queryText, limit, eligibility)
  return {
    tier: "tier3_fallback",
    nodes: dedupeNodes(legacyHits, limit),
    pageRanges: [],
    llmCalled: false,
  }
}
