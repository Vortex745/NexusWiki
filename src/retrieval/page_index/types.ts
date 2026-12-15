import type { PageIndexNode } from "../../types"

export interface PageIndexEligibilityQuery {
  tenantId?: string
  callerGroups?: readonly string[]
  knowledgeBaseIds?: readonly string[]
  restrictToActiveDocumentVersions?: boolean
}

export interface PageIndexDocSummary {
  documentId: string
  title: string
  nodeCount: number
  pageCount: number | null
  tokenHits: number
}

export interface PageIndexReadStore {
  searchNodes(
    query: string,
    limit: number,
    eligibility?: PageIndexEligibilityQuery
  ): PageIndexNode[]
  findNodesByPages?(
    pages: readonly number[],
    limit: number,
    eligibility?: PageIndexEligibilityQuery,
    documentIds?: readonly string[]
  ): PageIndexNode[]
  findNodesByTokens?(
    tokens: readonly string[],
    limit: number,
    eligibility?: PageIndexEligibilityQuery
  ): PageIndexNode[]
  listEligibleDocuments?(
    limit: number,
    eligibility?: PageIndexEligibilityQuery,
    queryTokens?: readonly string[]
  ): PageIndexDocSummary[]
  getTreesForDocuments?(
    documentIds: readonly string[],
    eligibility?: PageIndexEligibilityQuery
  ): PageIndexNode[]
}

export interface PageIndexPageRange {
  documentId: string
  pageStart: number
  pageEnd: number
}

export type PageIndexNavigationTier =
  | "legacy_stub"
  | "tier1_pages"
  | "tier1_toc"
  | "tier1_chapter"
  | "tier1_chapter_focused"
  | "tier2_llm"
  | "tier3_fallback"

export interface PageIndexNavigationResult {
  tier: PageIndexNavigationTier
  nodes: PageIndexNode[]
  pageRanges: PageIndexPageRange[]
  llmCalled: boolean
}
