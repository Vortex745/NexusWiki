import type { Chunk, Document, PageIndexNode } from "../../types"
import {
  extractPdfBookmarks,
  looksLikePdfBuffer,
  parseOutlineFromRawExtraction,
  type ExtractPdfBookmarksOptions,
  type PdfBookmarkEntry,
} from "./pdf_bookmarks"
import {
  applySummariesToNodes,
  summarizeMutableTree,
  type SummarizeTreeOptions,
  type SummarizeTreeStats,
} from "./summarizer"
import { buildPageIndexTree, type BuildPageIndexOptions } from "./tree_builder"

export * from "./pdf_bookmarks"
export * from "./tree_optimize"
export * from "./tree_builder"
export * from "./summarizer"
export * from "./workspace_chat"
export * from "./outline_format"

export interface BuildAndSummarizeOptions extends BuildPageIndexOptions, SummarizeTreeOptions {
  rawExtraction?: string | null
  pdfExtractOptions?: ExtractPdfBookmarksOptions
  skipBookmarkExtraction?: boolean
  skipSummaries?: boolean
}

export interface BuildAndSummarizeResult {
  nodes: PageIndexNode[]
  stats: SummarizeTreeStats | null
}

export async function buildAndSummarizePageIndex(
  doc: Document,
  chunks: readonly Chunk[],
  options: BuildAndSummarizeOptions = {}
): Promise<BuildAndSummarizeResult> {
  let bookmarks: readonly PdfBookmarkEntry[] | undefined = options.bookmarks
  let pageCount = options.pageCount ?? 0

  if (!bookmarks && !options.skipBookmarkExtraction) {
    const parsedFromRaw = parseOutlineFromRawExtraction(options.rawExtraction)
    if (parsedFromRaw) {
      bookmarks = parsedFromRaw.outline
      pageCount = Math.max(pageCount, parsedFromRaw.pageCount)
    } else if (looksLikePdfBuffer(doc.rawContent)) {
      const extracted = await extractPdfBookmarks(doc.rawContent!, {
        ...options.pdfExtractOptions,
        signal: options.signal,
      })
      if (extracted.outline.length > 0) bookmarks = extracted.outline
      pageCount = Math.max(pageCount, extracted.pageCount)
    }
  }

  const built = buildPageIndexTree(doc, chunks, {
    bookmarks,
    pageCount: pageCount > 0 ? pageCount : undefined,
    optimize: options.optimize,
  })

  if (built.nodes.length === 0 || options.skipSummaries) {
    return { nodes: built.nodes, stats: null }
  }

  const stats = await summarizeMutableTree(built.roots, built.pageTexts, {
    chat: options.chat,
    tenantId: options.tenantId ?? doc.tenantId,
    smallNodeTokens: options.smallNodeTokens,
    maxWords: options.maxWords,
    concurrency: options.concurrency,
    signal: options.signal,
  })

  return {
    nodes: applySummariesToNodes(built.roots, built.nodes),
    stats,
  }
}
