import type { DB } from "./db"
import type {
  PageIndexNode,
  PageIndexSummaryKind,
  PageIndexTocSource,
} from "../../types"
import { defaultKnowledgeBaseId } from "../../types/knowledge_base"

interface StoredRow {
  document_id: string
  node_id: string
  title: string
  section_path: string
  page_start: number | null
  page_end: number | null
  summary: string
  parent_id: string | null
  child_ids: string
  linked_chunk_ids: string
  tenant_id: string
  allowed_groups: string
  knowledge_base_id: string
  order_index?: number
  key_items?: string
  toc_source?: string
  summary_kind?: string
}

export interface PageIndexAccessMetadata {
  tenantId?: string
  allowedGroups?: string[]
  knowledgeBaseId?: string
}

export interface PageIndexNodeEligibility {
  tenantId?: string
  callerGroups?: readonly string[]
  knowledgeBaseIds?: readonly string[]
  restrictToActiveDocumentVersions?: boolean
}

export interface PageIndexDocumentSummary {
  documentId: string
  title: string
  nodeCount: number
  pageCount: number | null
  tokenHits: number
}

function parseStringArray(value: string | undefined): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

function parseTocSource(value: string | undefined): PageIndexTocSource {
  if (value === "bookmarks" || value === "hybrid" || value === "pages") {
    return value
  }
  return "headings"
}

function parseSummaryKind(value: string | undefined): PageIndexSummaryKind {
  if (value === "raw_leaf" || value === "llm") {
    return value
  }
  return "excerpt"
}

function toNode(row: StoredRow): PageIndexNode {
  return {
    documentId: row.document_id,
    nodeId: row.node_id,
    title: row.title,
    sectionPath: parseStringArray(row.section_path),
    pageStart: row.page_start,
    pageEnd: row.page_end,
    summary: row.summary,
    parentId: row.parent_id,
    childIds: parseStringArray(row.child_ids),
    linkedChunkIds: parseStringArray(row.linked_chunk_ids),
    orderIndex: typeof row.order_index === "number" ? row.order_index : 0,
    keyItems: parseStringArray(row.key_items),
    tocSource: parseTocSource(row.toc_source),
    summaryKind: parseSummaryKind(row.summary_kind),
    tenantId: row.tenant_id,
    allowedGroups: parseStringArray(row.allowed_groups),
    knowledgeBaseId: row.knowledge_base_id,
  }
}

function escapeLike(value: string): string {
  return `%${value.replace(/[%_\\]/g, "\\$&")}%`
}

function appendEligibilityClauses(
  conditions: string[],
  params: Array<string | number>,
  eligibility?: PageIndexNodeEligibility,
  tableAlias = "page_index_nodes"
): void {
  if (eligibility?.tenantId !== undefined) {
    conditions.push(`${tableAlias}.tenant_id = ?`)
    params.push(eligibility.tenantId)
  }

  const callerGroups = eligibility?.callerGroups ?? []
  if (callerGroups.length > 0) {
    conditions.push(
      `(json_valid(${tableAlias}.allowed_groups) = 0
         OR json_array_length(${tableAlias}.allowed_groups) = 0
         OR EXISTS (
           SELECT 1 FROM json_each(${tableAlias}.allowed_groups) ag
           WHERE ag.value IN (${callerGroups.map(() => "?").join(", ")})))`
    )
    params.push(...callerGroups)
  }

  const knowledgeBaseIds = eligibility?.knowledgeBaseIds
  if (knowledgeBaseIds !== undefined) {
    if (knowledgeBaseIds.length === 0) {
      conditions.push("0")
    } else {
      conditions.push(
        `${tableAlias}.knowledge_base_id IN (${knowledgeBaseIds.map(() => "?").join(", ")})`
      )
      params.push(...knowledgeBaseIds)
    }
  }

  if (eligibility?.restrictToActiveDocumentVersions) {
    conditions.push(
      `EXISTS (SELECT 1 FROM sources s WHERE s.lifecycle_state = 'active' AND s.active_doc_id = ${tableAlias}.document_id)`
    )
  }
}

function mergePageIntervals(pages: readonly number[]): Array<[number, number]> {
  const valid = [...new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))].sort(
    (a, b) => a - b
  )
  if (valid.length === 0) return []
  const intervals: Array<[number, number]> = []
  let start = valid[0]
  let end = valid[0]
  for (let i = 1; i < valid.length; i += 1) {
    if (valid[i] === end + 1) {
      end = valid[i]
    } else {
      intervals.push([start, end])
      start = valid[i]
      end = valid[i]
    }
  }
  intervals.push([start, end])
  return intervals.slice(0, 16)
}

export class PageIndexRepository {
  constructor(private db: DB) {}

  replaceNodes(
    documentId: string,
    nodes: PageIndexNode[],
    accessMetadata?: PageIndexAccessMetadata
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM page_index_nodes WHERE document_id = ?").run(documentId)
      const insert = this.db.prepare(
        `INSERT INTO page_index_nodes (
          document_id, node_id, title, section_path, page_start, page_end,
          summary, parent_id, child_ids, linked_chunk_ids,
          tenant_id, allowed_groups, knowledge_base_id,
          order_index, key_items, toc_source, summary_kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      const tenantId = accessMetadata?.tenantId ?? "default"
      const allowedGroups = JSON.stringify(accessMetadata?.allowedGroups ?? [])
      const knowledgeBaseId = accessMetadata?.knowledgeBaseId ??
        defaultKnowledgeBaseId(tenantId)
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]
        insert.run(
          node.documentId,
          node.nodeId,
          node.title,
          JSON.stringify(node.sectionPath),
          node.pageStart,
          node.pageEnd,
          node.summary,
          node.parentId,
          JSON.stringify(node.childIds),
          JSON.stringify(node.linkedChunkIds),
          tenantId,
          allowedGroups,
          knowledgeBaseId,
          typeof node.orderIndex === "number" ? node.orderIndex : i,
          JSON.stringify(node.keyItems ?? []),
          node.tocSource ?? "headings",
          node.summaryKind ?? "excerpt"
        )
      }
    })
    tx()
  }

  getNodesByDocument(documentId: string): PageIndexNode[] {
    const rows = this.db.prepare(
      "SELECT * FROM page_index_nodes WHERE document_id = ? ORDER BY order_index, node_id"
    ).all(documentId) as StoredRow[]
    return rows.map(toNode)
  }

  searchNodes(query: string, limit: number, eligibility?: PageIndexNodeEligibility): PageIndexNode[] {
    const pattern = `%${query.replace(/[%_]/g, "\\$&")}%`
    const conditions: string[] = [
      "(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')",
    ]
    const params: Array<string | number> = [pattern, pattern]
    appendEligibilityClauses(conditions, params, eligibility)

    const rows = this.db.prepare(
      `SELECT * FROM page_index_nodes
       WHERE ${conditions.join(" AND ")}
       ORDER BY document_id, node_id
       LIMIT ?`
    ).all(...params, limit) as StoredRow[]
    return rows.map(toNode)
  }

  findNodesByPages(
    pages: readonly number[],
    limit: number,
    eligibility?: PageIndexNodeEligibility,
    documentIds?: readonly string[]
  ): PageIndexNode[] {
    const intervals = mergePageIntervals(pages)
    if (intervals.length === 0 || limit <= 0) return []
    const conditions: string[] = [
      "page_index_nodes.page_start IS NOT NULL",
      "page_index_nodes.page_end IS NOT NULL",
    ]
    const params: Array<string | number> = []

    const intervalClauses = intervals.map(([start, end]) => {
      params.push(end, start)
      return "(page_index_nodes.page_start <= ? AND page_index_nodes.page_end >= ?)"
    })
    conditions.push(`(${intervalClauses.join(" OR ")})`)

    if (documentIds && documentIds.length > 0) {
      conditions.push(
        `page_index_nodes.document_id IN (${documentIds.map(() => "?").join(", ")})`
      )
      params.push(...documentIds)
    }

    appendEligibilityClauses(conditions, params, eligibility)

    const rows = this.db.prepare(
      `SELECT * FROM page_index_nodes
       WHERE ${conditions.join(" AND ")}
       ORDER BY (page_index_nodes.page_end - page_index_nodes.page_start) ASC,
                page_index_nodes.document_id,
                page_index_nodes.order_index,
                page_index_nodes.node_id
       LIMIT ?`
    ).all(...params, limit) as StoredRow[]
    return rows.map(toNode)
  }

  findNodesByTokens(
    tokens: readonly string[],
    limit: number,
    eligibility?: PageIndexNodeEligibility
  ): PageIndexNode[] {
    const normalized = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))].slice(0, 8)
    if (normalized.length === 0 || limit <= 0) return []

    const scoreParts: string[] = []
    const scoreParams: Array<string | number> = []
    const matchParts: string[] = []
    const matchParams: Array<string | number> = []

    for (const token of normalized) {
      const pattern = escapeLike(token)
      scoreParts.push(
        `(CASE WHEN page_index_nodes.title LIKE ? ESCAPE '\\' THEN 3 ELSE 0 END` +
          ` + CASE WHEN page_index_nodes.key_items LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END` +
          ` + CASE WHEN page_index_nodes.summary LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`
      )
      scoreParams.push(pattern, pattern, pattern)
      matchParts.push(
        `(page_index_nodes.title LIKE ? ESCAPE '\\' OR page_index_nodes.key_items LIKE ? ESCAPE '\\' OR page_index_nodes.summary LIKE ? ESCAPE '\\')`
      )
      matchParams.push(pattern, pattern, pattern)
    }

    const conditions: string[] = [`(${matchParts.join(" OR ")})`]
    const whereParams: Array<string | number> = [...matchParams]
    appendEligibilityClauses(conditions, whereParams, eligibility)

    const rows = this.db.prepare(
      `SELECT page_index_nodes.*, (${scoreParts.join(" + ")}) AS match_score
       FROM page_index_nodes
       WHERE ${conditions.join(" AND ")}
       ORDER BY match_score DESC,
                page_index_nodes.document_id,
                page_index_nodes.order_index,
                page_index_nodes.node_id
       LIMIT ?`
    ).all(...scoreParams, ...whereParams, limit) as StoredRow[]
    return rows.map(toNode)
  }

  listEligibleDocuments(
    limit: number,
    eligibility?: PageIndexNodeEligibility,
    queryTokens?: readonly string[]
  ): PageIndexDocumentSummary[] {
    if (limit <= 0) return []
    const tokens = [...new Set((queryTokens ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 8)
    const hitParts: string[] = []
    const hitParams: Array<string | number> = []
    for (const token of tokens) {
      const pattern = escapeLike(token)
      hitParts.push(
        `(CASE WHEN page_index_nodes.title LIKE ? ESCAPE '\\' OR page_index_nodes.key_items LIKE ? ESCAPE '\\' OR page_index_nodes.summary LIKE ? ESCAPE '\\' OR COALESCE(d.title, '') LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`
      )
      hitParams.push(pattern, pattern, pattern, pattern)
    }
    const tokenHitsExpr = hitParts.length > 0 ? `SUM(${hitParts.join(" + ")})` : "0"

    const conditions: string[] = ["1 = 1"]
    const whereParams: Array<string | number> = []
    appendEligibilityClauses(conditions, whereParams, eligibility)

    const rows = this.db.prepare(
      `SELECT page_index_nodes.document_id AS document_id,
              COALESCE(MAX(d.title), page_index_nodes.document_id) AS title,
              COUNT(*) AS node_count,
              MAX(page_index_nodes.page_end) AS page_count,
              ${tokenHitsExpr} AS token_hits
       FROM page_index_nodes
       LEFT JOIN documents d ON d.doc_id = page_index_nodes.document_id
       WHERE ${conditions.join(" AND ")}
       GROUP BY page_index_nodes.document_id
       ORDER BY token_hits DESC, node_count DESC, page_index_nodes.document_id
       LIMIT ?`
    ).all(...hitParams, ...whereParams, limit) as Array<{
      document_id: string
      title: string
      node_count: number
      page_count: number | null
      token_hits: number
    }>
    return rows.map((row) => ({
      documentId: row.document_id,
      title: row.title,
      nodeCount: row.node_count,
      pageCount: row.page_count,
      tokenHits: row.token_hits ?? 0,
    }))
  }

  hasEligibleDocuments(eligibility?: PageIndexNodeEligibility): boolean {
    const conditions: string[] = ["1 = 1"]
    const params: Array<string | number> = []
    appendEligibilityClauses(conditions, params, eligibility)
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM page_index_nodes
         WHERE ${conditions.join(" AND ")}
         LIMIT 1`
      )
      .get(...params) as { found?: number } | undefined
    return row?.found === 1
  }

  getTreesForDocuments(
    documentIds: readonly string[],
    eligibility?: PageIndexNodeEligibility
  ): PageIndexNode[] {
    const uniqueIds = [...new Set(documentIds.filter(Boolean))]
    if (uniqueIds.length === 0) return []
    const conditions: string[] = [
      `page_index_nodes.document_id IN (${uniqueIds.map(() => "?").join(", ")})`,
    ]
    const params: Array<string | number> = [...uniqueIds]
    appendEligibilityClauses(conditions, params, eligibility)

    const rows = this.db.prepare(
      `SELECT * FROM page_index_nodes
       WHERE ${conditions.join(" AND ")}
       ORDER BY page_index_nodes.document_id,
                page_index_nodes.order_index,
                page_index_nodes.node_id`
    ).all(...params) as StoredRow[]
    return rows.map(toNode)
  }
}
