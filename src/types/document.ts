export interface Document {
  id: string
  sourceId: string
  contentHash: string
  version: number
  title: string
  source: string
  content: string
  rawContent?: Buffer | null
  fileName?: string | null
  mimeType?: string | null
  parserOverride?: string | null
  metadata: Record<string, unknown>
  createdAt: Date
  /**
   * Ticket 06 P2: access metadata inherited from the Source at insert time.
   * Optional on the type so existing test mocks don't break; the SQLite row
   * is NOT NULL DEFAULT so repo reads always populate these fields.
   */
  tenantId?: string
  allowedGroups?: string[]
  /**
   * Ticket 03 (KB-02A): the knowledge base that owns this document. Optional
   * on the type so existing test mocks don't break; the SQLite row is
   * NOT NULL and repo reads always populate it.
   */
  knowledgeBaseId?: string
}

export interface Chunk {
  id: string
  documentId: string
  content: string
  embedding?: number[]
  parentId?: string
  childrenIds: string[]
  metadata: Record<string, unknown>
  /** Ticket 06 P4: populated on Elasticsearch persistence and reads. */
  tenantId?: string
  allowedGroups?: string[]
}

export interface Entity {
  id: string
  name: string
  type: string
  aliases: string[]
  metadata: Record<string, unknown>
}

export interface Wikilink {
  sourceEntityId: string
  targetEntityId: string
  relation: string
  weight: number
  provenance?: Array<{
    documentId: string
    chunkId: string
    tenantId?: string
    allowedGroups?: string[]
    /**
     * Ticket 03 (KB-02A): the knowledge base of the contributing chunk,
     * appended as the 6th element of the persisted provenance array.
     * Optional so 2/4-element legacy entries still parse.
     */
    knowledgeBaseId?: string
  }>
}

export type PageIndexSummaryKind = "raw_leaf" | "llm" | "excerpt"
export type PageIndexTocSource = "headings" | "bookmarks" | "hybrid" | "pages"

export interface PageIndexNode {
  documentId: string
  nodeId: string
  title: string
  sectionPath: string[]
  pageStart: number | null
  pageEnd: number | null
  summary: string
  parentId: string | null
  childIds: string[]
  linkedChunkIds: string[]
  orderIndex?: number
  keyItems?: string[]
  tocSource?: PageIndexTocSource
  summaryKind?: PageIndexSummaryKind
  /**
   * Ticket 06 P3: access metadata inherited from the Document at insert time.
   * Optional on the type so existing test mocks don't break; the SQLite row
   * is NOT NULL DEFAULT so repo reads always populate these fields.
   */
  tenantId?: string
  allowedGroups?: string[]
  /** Ticket 03 (KB-02A): the knowledge base that owns this document. */
  knowledgeBaseId?: string
}
