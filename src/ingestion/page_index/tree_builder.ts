import { v5 as uuid } from "uuid"
import type { Chunk, Document, PageIndexNode, PageIndexTocSource } from "../../types"
import { applyEmbeddedBookmarks, type PdfBookmarkEntry } from "./pdf_bookmarks"
import {
  addIntroNodes,
  addPrefaceNode,
  flattenTree,
  optimizeTreeDeterministic,
  subtreeEnd,
  type MutableTreeNode,
} from "./tree_optimize"

const DEFAULT_EXCERPT_MAX_CHARS = 200

export interface BuildPageIndexOptions {
  bookmarks?: readonly PdfBookmarkEntry[]
  pageCount?: number
  optimize?: boolean
}

export interface BuiltPageIndexTree {
  nodes: PageIndexNode[]
  roots: MutableTreeNode[]
  tocSource: PageIndexTocSource
  pageCount: number
  textByNodeId: Map<string, string>
  pageTexts: string[]
}

function sectionPathOf(chunk: Chunk): string[] {
  if (!Array.isArray(chunk.metadata.sectionPath)) return []
  return (chunk.metadata.sectionPath as unknown[])
    .map((part) => (typeof part === "string" ? part.trim() : typeof part === "number" ? String(part) : ""))
    .filter(Boolean)
}

export function extractChunkPages(chunk: Chunk): number[] {
  const pages = new Set<number>()
  if (typeof chunk.metadata.page === "number" && Number.isInteger(chunk.metadata.page) && chunk.metadata.page >= 1) {
    pages.add(chunk.metadata.page)
  }
  const normalizedBlocks = chunk.metadata.normalizedBlocks
  if (Array.isArray(normalizedBlocks)) {
    for (const block of normalizedBlocks) {
      if (
        block &&
        typeof block === "object" &&
        typeof (block as { page?: unknown }).page === "number"
      ) {
        const page = (block as { page: number }).page
        if (Number.isInteger(page) && page >= 1) pages.add(page)
      }
    }
  }
  return [...pages].sort((a, b) => a - b)
}

function collectPageTexts(chunks: readonly Chunk[], pageCount: number): string[] {
  if (pageCount < 1) return []
  const byPage = new Map<number, string[]>()
  for (const chunk of chunks) {
    if (chunk.metadata.kind === "parent") continue
    const pages = extractChunkPages(chunk)
    const targetPage = pages[0]
    if (!targetPage || targetPage > pageCount) continue
    const list = byPage.get(targetPage)
    if (list) list.push(chunk.content)
    else byPage.set(targetPage, [chunk.content])
  }
  const texts: string[] = []
  for (let p = 1; p <= pageCount; p += 1) {
    texts.push((byPage.get(p) ?? []).join("\n\n"))
  }
  return texts
}

function pageLinesOf(pageTexts: readonly string[]): string[][] {
  return pageTexts.map((text) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  )
}

function deriveSectionTitle(sectionPath: readonly string[], parent: Chunk, docTitle: string): string {
  const leaf = sectionPath.at(-1)?.trim()
  if (leaf) return leaf
  const metaTitle = typeof parent.metadata.title === "string" ? parent.metadata.title.trim() : ""
  if (metaTitle) return metaTitle
  return docTitle
}

function buildDetectedTree(
  doc: Document,
  chunks: readonly Chunk[],
  childById: Map<string, Chunk>
): { roots: MutableTreeNode[]; maxObservedPage: number } {
  const parents = chunks.filter((chunk) => chunk.metadata.kind === "parent")
  let maxObservedPage = 0
  for (const chunk of chunks) {
    const pages = extractChunkPages(chunk)
    if (pages.length > 0) {
      maxObservedPage = Math.max(maxObservedPage, pages[pages.length - 1])
    }
  }

  if (parents.length === 0) {
    return { roots: [], maxObservedPage }
  }

  interface GroupRecord {
    sectionPath: string[]
    title: string
    parents: Chunk[]
    linkedChunkIds: string[]
    pages: number[]
    text: string
  }

  const groupsByKey = new Map<string, GroupRecord>()
  const groupOrder: string[] = []

  for (const parent of parents) {
    const sectionPath = sectionPathOf(parent)
    const key = sectionPath.join("\0")
    const linkedIds = parent.childrenIds.filter(Boolean)
    const linkedChildren = linkedIds
      .map((id) => childById.get(id))
      .filter((child): child is Chunk => Boolean(child))
    const chunkPages = [
      ...extractChunkPages(parent),
      ...linkedChildren.flatMap(extractChunkPages),
    ]

    const existing = groupsByKey.get(key)
    if (existing) {
      existing.parents.push(parent)
      const seen = new Set(existing.linkedChunkIds)
      for (const id of linkedIds) {
        if (!seen.has(id)) {
          seen.add(id)
          existing.linkedChunkIds.push(id)
        }
      }
      existing.pages.push(...chunkPages)
      if (parent.content.trim()) {
        existing.text = existing.text ? `${existing.text}\n\n${parent.content}` : parent.content
      }
    } else {
      groupOrder.push(key)
      groupsByKey.set(key, {
        sectionPath,
        title: deriveSectionTitle(sectionPath, parent, doc.title),
        parents: [parent],
        linkedChunkIds: [...new Set(linkedIds)],
        pages: [...chunkPages],
        text: parent.content,
      })
    }
  }

  const nodeByKey = new Map<string, MutableTreeNode>()
  const roots: MutableTreeNode[] = []

  const ensureNode = (sectionPath: string[], titleOverride?: string): MutableTreeNode => {
    const key = sectionPath.join("\0")
    const existing = nodeByKey.get(key)
    if (existing) return existing
    const title = titleOverride ?? sectionPath.at(-1) ?? doc.title
    const node: MutableTreeNode = {
      title,
      sectionPath: [...sectionPath],
      startIndex: null,
      endIndex: null,
      summary: "",
      linkedChunkIds: [],
      nodes: [],
    }
    nodeByKey.set(key, node)
    if (sectionPath.length > 1) {
      const parentNode = ensureNode(sectionPath.slice(0, -1))
      parentNode.nodes.push(node)
    } else {
      roots.push(node)
    }
    return node
  }

  for (const key of groupOrder) {
    const group = groupsByKey.get(key)!
    const node = ensureNode(group.sectionPath, group.title)
    node.title = group.title
    const seen = new Set(node.linkedChunkIds)
    for (const id of group.linkedChunkIds) {
      if (!seen.has(id)) {
        seen.add(id)
        node.linkedChunkIds.push(id)
      }
    }
    node.text = group.text
    if (group.pages.length > 0) {
      const sorted = [...group.pages].sort((a, b) => a - b)
      node.startIndex = node.startIndex === null ? sorted[0] : Math.min(node.startIndex, sorted[0])
      node.endIndex =
        node.endIndex === null
          ? sorted[sorted.length - 1]
          : Math.max(node.endIndex, sorted[sorted.length - 1])
    }
  }

  const promoteRanges = (nodes: MutableTreeNode[]): { start: number | null; end: number | null } => {
    let minStart: number | null = null
    let maxEnd: number | null = null
    for (const node of nodes) {
      if (node.nodes.length > 0) {
        const childSpan = promoteRanges(node.nodes)
        if (childSpan.start !== null) {
          node.startIndex =
            node.startIndex === null ? childSpan.start : Math.min(node.startIndex, childSpan.start)
        }
        if (childSpan.end !== null) {
          node.endIndex =
            node.endIndex === null ? childSpan.end : Math.max(node.endIndex, childSpan.end)
        }
      }
      if (node.startIndex !== null) {
        minStart = minStart === null ? node.startIndex : Math.min(minStart, node.startIndex)
      }
      if (node.endIndex !== null) {
        maxEnd = maxEnd === null ? node.endIndex : Math.max(maxEnd, node.endIndex)
      }
    }
    return { start: minStart, end: maxEnd }
  }
  promoteRanges(roots)

  return { roots, maxObservedPage }
}

function buildPageFallbackNodes(pageCount: number, pageTexts: readonly string[]): MutableTreeNode[] {
  const nodes: MutableTreeNode[] = []
  for (let p = 1; p <= pageCount; p += 1) {
    nodes.push({
      title: `Page ${p}`,
      sectionPath: [`Page ${p}`],
      startIndex: p,
      endIndex: p,
      summary: "",
      linkedChunkIds: [],
      text: pageTexts[p - 1] ?? "",
      nodes: [],
    })
  }
  return nodes
}

function fillMissingPageBounds(roots: MutableTreeNode[], pageCount: number): void {
  if (pageCount < 1) return
  const flat = flattenTree(roots).map(({ node }) => node)
  const hasAnyPage = flat.some((node) => node.startIndex !== null)
  if (!hasAnyPage) return

  let cursor = 1
  for (const node of flat) {
    if (node.startIndex === null) {
      node.startIndex = cursor
    } else {
      cursor = node.startIndex
    }
    if (node.endIndex === null || node.endIndex < node.startIndex) {
      node.endIndex = node.startIndex
    }
  }

  for (let i = 0; i < flat.length; i += 1) {
    const node = flat[i]
    if (node.nodes.length === 0 && node.endIndex !== null) {
      node.endIndex = Math.min(pageCount, Math.max(node.startIndex!, node.endIndex))
    }
  }

  const promote = (nodes: MutableTreeNode[]): number => {
    let maxEnd = 1
    for (const node of nodes) {
      if (node.nodes.length > 0) {
        const childMax = promote(node.nodes)
        node.endIndex = Math.max(node.endIndex ?? node.startIndex ?? 1, childMax)
      }
      if (node.endIndex !== null) {
        node.endIndex = Math.min(pageCount, Math.max(node.startIndex ?? 1, node.endIndex))
        maxEnd = Math.max(maxEnd, node.endIndex)
      }
    }
    return maxEnd
  }
  promote(roots)

  const lastRoot = roots[roots.length - 1]
  if (lastRoot && lastRoot.endIndex !== null && lastRoot.endIndex < pageCount) {
    let tail: MutableTreeNode | undefined = lastRoot
    while (tail) {
      tail.endIndex = pageCount
      tail = tail.nodes[tail.nodes.length - 1]
    }
  }
}

function sortSiblingsByPage(nodes: MutableTreeNode[]): void {
  const allPaged = nodes.every((node) => node.startIndex !== null)
  if (allPaged && nodes.length > 1) {
    const indexed = nodes.map((node, idx) => ({ node, idx }))
    indexed.sort((a, b) =>
      a.node.startIndex! !== b.node.startIndex!
        ? a.node.startIndex! - b.node.startIndex!
        : a.idx - b.idx
    )
    for (let i = 0; i < indexed.length; i += 1) nodes[i] = indexed[i].node
  }
  for (const node of nodes) {
    if (node.nodes.length > 0) sortSiblingsByPage(node.nodes)
  }
}

function hydrateMissingLinksAndText(
  roots: MutableTreeNode[],
  chunks: readonly Chunk[],
  pageTexts: readonly string[]
): void {
  const childChunksWithPages = chunks
    .filter((chunk) => chunk.metadata.kind !== "parent")
    .map((chunk) => ({ chunk, pages: extractChunkPages(chunk) }))
    .filter(({ pages }) => pages.length > 0)

  for (const { node } of flattenTree(roots)) {
    const start = node.startIndex
    const end = node.endIndex !== null ? subtreeEnd(node) : null
    if (node.linkedChunkIds.length === 0 && start !== null && end !== null) {
      const matched = childChunksWithPages
        .filter(({ pages }) => pages.some((page) => page >= start && page <= end))
        .map(({ chunk }) => chunk.id)
      node.linkedChunkIds = [...new Set(matched)]
    }
    if (!node.text?.trim() && start !== null && end !== null && pageTexts.length > 0) {
      const slice: string[] = []
      for (let p = start; p <= Math.min(end, pageTexts.length); p += 1) {
        if (pageTexts[p - 1]?.trim()) slice.push(pageTexts[p - 1].trim())
      }
      if (slice.length > 0) node.text = slice.join("\n\n")
    }
  }
}

function deterministicExcerpt(node: MutableTreeNode): string {
  if (node.nodes.length > 0) {
    const childTitles = node.nodes
      .map((child) => child.title.trim())
      .filter(Boolean)
      .join("; ")
    if (childTitles) return childTitles.slice(0, DEFAULT_EXCERPT_MAX_CHARS)
  }
  const compact = (node.text ?? "").replace(/\s+/g, " ").trim()
  if (compact) return compact.slice(0, DEFAULT_EXCERPT_MAX_CHARS)
  if (node.keyItems && node.keyItems.length > 0) {
    return node.keyItems.join("; ").slice(0, DEFAULT_EXCERPT_MAX_CHARS)
  }
  return node.title.slice(0, DEFAULT_EXCERPT_MAX_CHARS)
}

export function materializeTreeNodes(
  doc: Document,
  roots: MutableTreeNode[],
  tocSource: PageIndexTocSource
): { nodes: PageIndexNode[]; textByNodeId: Map<string, string> } {
  const nodes: PageIndexNode[] = []
  const textByNodeId = new Map<string, string>()

  let order = 0
  const assignIds = (siblings: MutableTreeNode[], prefix: string[]): void => {
    for (const node of siblings) {
      const path = [...prefix, node.title]
      node.sectionPath = path
      const orderIndex = order
      order += 1
      const idSeed = `kefu-rag:page-index:${doc.id}:${orderIndex}:${path.join("\0")}`
      node.nodeId = uuid(idSeed, uuid.URL)
      assignIds(node.nodes, path)
    }
  }
  assignIds(roots, [])

  let emitIndex = 0
  const emit = (siblings: MutableTreeNode[], parentId: string | null): void => {
    for (const node of siblings) {
      const nodeId = node.nodeId!
      const orderIndex = emitIndex
      emitIndex += 1
      const childIds = node.nodes
        .map((child) => child.nodeId!)
        .filter((childId) => childId !== nodeId)
      const summary = node.summary.trim() || deterministicExcerpt(node)
      nodes.push({
        documentId: doc.id,
        nodeId,
        title: node.title,
        sectionPath: node.sectionPath,
        pageStart: node.startIndex,
        pageEnd: node.endIndex,
        summary,
        parentId,
        childIds,
        linkedChunkIds: [...new Set(node.linkedChunkIds)],
        orderIndex,
        keyItems: node.keyItems && node.keyItems.length > 0 ? [...node.keyItems] : [],
        tocSource,
        summaryKind: node.summaryKind ?? "excerpt",
      })
      textByNodeId.set(nodeId, node.text ?? "")
      emit(node.nodes, nodeId)
    }
  }
  emit(roots, null)

  return { nodes, textByNodeId }
}

export function buildPageIndexTree(
  doc: Document,
  chunks: readonly Chunk[],
  options: BuildPageIndexOptions = {}
): BuiltPageIndexTree {
  const childById = new Map(chunks.map((chunk) => [chunk.id, chunk]))
  const { roots: detectedRoots, maxObservedPage } = buildDetectedTree(doc, chunks, childById)
  const pageCount = Math.max(options.pageCount ?? 0, maxObservedPage)
  const pageTexts = collectPageTexts(chunks, pageCount)
  const pageLines = pageLinesOf(pageTexts)

  let roots = detectedRoots
  let tocSource: PageIndexTocSource = "headings"

  const isSingleUnheadedRoot =
    roots.length === 1 &&
    roots[0].nodes.length === 0 &&
    roots[0].sectionPath.length === 0

  if (options.bookmarks && options.bookmarks.length > 0 && pageCount > 0) {
    const baseDetected = isSingleUnheadedRoot ? [] : roots
    const merged = applyEmbeddedBookmarks(baseDetected, options.bookmarks, pageCount, pageTexts)
    roots = merged.roots
    tocSource = merged.tocSource
  }

  if ((roots.length === 0 || isSingleUnheadedRoot) && tocSource === "headings") {
    if (pageCount > 0 && (roots.length > 0 || chunks.some((c) => extractChunkPages(c).length > 0))) {
      roots = buildPageFallbackNodes(pageCount, pageTexts)
      tocSource = "pages"
    }
  }

  if (roots.length === 0) {
    return {
      nodes: [],
      roots: [],
      tocSource,
      pageCount,
      textByNodeId: new Map(),
      pageTexts,
    }
  }

  sortSiblingsByPage(roots)
  if (pageCount > 0) {
    fillMissingPageBounds(roots, pageCount)
    const firstStart = roots[0].startIndex
    const hasLeadingPages =
      firstStart !== null &&
      firstStart > 1 &&
      (options.pageCount !== undefined ||
        pageTexts.slice(0, firstStart - 1).some((text) => text.trim().length > 0))
    if (tocSource !== "pages" && hasLeadingPages) {
      addPrefaceNode(roots, pageLines)
    }
    if (tocSource !== "pages") {
      addIntroNodes(roots, pageLines)
    }
    if (options.optimize !== false && tocSource !== "pages") {
      optimizeTreeDeterministic(roots)
    }
  }

  hydrateMissingLinksAndText(roots, chunks, pageTexts)

  const { nodes, textByNodeId } = materializeTreeNodes(doc, roots, tocSource)
  return {
    nodes,
    roots,
    tocSource,
    pageCount,
    textByNodeId,
    pageTexts,
  }
}
