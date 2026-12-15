import type { Chunk, Document, PageIndexNode } from "../../types"
import {
  resolvePageIndexAdmission,
  type PageIndexAdmissionPolicy,
  type PageIndexAdmissionResult,
  type PageIndexTypeSafeTarget,
} from "./admission"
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

export * from "./admission"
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
  admissionPolicy?: PageIndexAdmissionPolicy
  typesafe?: PageIndexTypeSafeTarget | null
}

export interface BuildAndSummarizeResult {
  nodes: PageIndexNode[]
  stats: SummarizeTreeStats | null
  admission?: PageIndexAdmissionResult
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
      const childChars = chunks
        .filter((chunk) => chunk.metadata.kind !== "parent")
        .reduce((sum, chunk) => sum + chunk.content.trim().length, 0)
      const minChars = options.admissionPolicy?.minChars
      const skipSmallPdfOutline =
        minChars !== undefined && minChars > 0 && childChars > 0 && childChars < minChars
      if (!skipSmallPdfOutline) {
        const extracted = await extractPdfBookmarks(doc.rawContent!, {
          ...options.pdfExtractOptions,
          signal: options.signal,
        })
        if (extracted.outline.length > 0) bookmarks = extracted.outline
        pageCount = Math.max(pageCount, extracted.pageCount)
      }
    }
  }

  let admission: PageIndexAdmissionResult | undefined
  if (options.admissionPolicy) {
    admission = await resolvePageIndexAdmission(doc, chunks, {
      bookmarks,
      pageCount: pageCount > 0 ? pageCount : undefined,
      policy: options.admissionPolicy,
      tenantId: options.tenantId ?? doc.tenantId,
      typesafe: options.typesafe,
      signal: options.signal,
    })
    if (admission.decision === "rag_only") {
      return { nodes: [], stats: null, admission }
    }
  }

  const built = buildPageIndexTree(doc, chunks, {
    bookmarks,
    pageCount: pageCount > 0 ? pageCount : undefined,
    optimize: options.optimize,
  })

  if (built.nodes.length === 0 || options.skipSummaries) {
    return { nodes: built.nodes, stats: null, ...(admission ? { admission } : {}) }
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
    ...(admission ? { admission } : {}),
  }
}
