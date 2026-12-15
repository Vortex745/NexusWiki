import type { PageIndexNode } from "../../types"

export const DEFAULT_OUTLINE_CHAR_BUDGET = 8_000
const DEFAULT_SUMMARY_PREVIEW_CHARS = 120

export interface FormatOutlineOptions {
  includeSummary?: boolean
  maxSummaryChars?: number
  docLabel?: string
  aliasPrefix?: string
  startAliasIndex?: number
}

export interface FormattedOutline {
  text: string
  lines: Array<{
    alias: string
    node: PageIndexNode
    depth: number
    line: string
  }>
  aliasToNode: Map<string, PageIndexNode>
  nextAliasIndex: number
}

export interface PaginatedOutline {
  part: number
  totalParts: number
  hasMore: boolean
  text: string
  nodes: PageIndexNode[]
}

function sortDocumentNodes(nodes: readonly PageIndexNode[]): PageIndexNode[] {
  return [...nodes].sort((a, b) => {
    const orderA = a.orderIndex ?? 0
    const orderB = b.orderIndex ?? 0
    if (orderA !== orderB) return orderA - orderB
    return a.nodeId.localeCompare(b.nodeId)
  })
}

function computeDepths(nodes: readonly PageIndexNode[]): Map<string, number> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]))
  const depths = new Map<string, number>()

  const depthOf = (node: PageIndexNode, visiting: Set<string>): number => {
    const cached = depths.get(node.nodeId)
    if (cached !== undefined) return cached
    if (!node.parentId || !byId.has(node.parentId) || visiting.has(node.nodeId)) {
      const derived = Math.max(0, node.sectionPath.length - 1)
      depths.set(node.nodeId, derived)
      return derived
    }
    visiting.add(node.nodeId)
    const parentDepth = depthOf(byId.get(node.parentId)!, visiting)
    const depth = parentDepth + 1
    depths.set(node.nodeId, depth)
    return depth
  }

  for (const node of nodes) {
    depthOf(node, new Set())
  }
  return depths
}

function pageTag(node: PageIndexNode): string {
  if (node.pageStart === null && node.pageEnd === null) return ""
  const start = node.pageStart ?? node.pageEnd!
  const end = node.pageEnd ?? node.pageStart!
  return start === end ? ` (p.${start})` : ` (p.${start}-${end})`
}

function compactText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

export function formatCompactOutline(
  nodes: readonly PageIndexNode[],
  options: FormatOutlineOptions = {}
): FormattedOutline {
  const ordered = sortDocumentNodes(nodes)
  const depths = computeDepths(ordered)
  const includeSummary = options.includeSummary ?? true
  const maxSummaryChars = options.maxSummaryChars ?? DEFAULT_SUMMARY_PREVIEW_CHARS
  const aliasPrefix = options.aliasPrefix ?? "N"
  let cursor = options.startAliasIndex ?? 0

  const aliasToNode = new Map<string, PageIndexNode>()
  const lines: FormattedOutline["lines"] = []

  for (const node of ordered) {
    const alias = `${aliasPrefix}${String(cursor).padStart(4, "0")}`
    cursor += 1
    aliasToNode.set(alias, node)

    const depth = depths.get(node.nodeId) ?? 0
    const indent = "  ".repeat(Math.min(depth, 6))
    const title = compactText(node.title, 140)
    const pages = pageTag(node)
    const keyItemsSuffix =
      node.keyItems && node.keyItems.length > 0
        ? ` [${compactText(node.keyItems.slice(0, 4).join(", "), 80)}]`
        : ""
    const summarySuffix =
      includeSummary && node.summary.trim()
        ? ` | ${compactText(node.summary, maxSummaryChars)}`
        : ""
    const line = `${indent}[${alias}] ${title}${pages}${keyItemsSuffix}${summarySuffix}`
    lines.push({ alias, node, depth, line })
  }

  const header = options.docLabel ? `${options.docLabel}\n` : ""
  const text = `${header}${lines.map((entry) => entry.line).join("\n")}`.trim()

  return {
    text,
    lines,
    aliasToNode,
    nextAliasIndex: cursor,
  }
}

export function paginateOutline(
  nodes: readonly PageIndexNode[],
  options: {
    charBudget?: number
    part?: number
    includeSummary?: boolean
    maxSummaryChars?: number
    docLabel?: string
  } = {}
): PaginatedOutline {
  const budget = Math.max(500, options.charBudget ?? DEFAULT_OUTLINE_CHAR_BUDGET)
  const formatted = formatCompactOutline(nodes, {
    includeSummary: options.includeSummary ?? true,
    maxSummaryChars: options.maxSummaryChars ?? DEFAULT_SUMMARY_PREVIEW_CHARS,
    docLabel: options.docLabel,
  })

  if (formatted.lines.length === 0) {
    return {
      part: 1,
      totalParts: 1,
      hasMore: false,
      text: "",
      nodes: [],
    }
  }

  const parts: Array<{ lines: string[]; nodes: PageIndexNode[] }> = []
  let currentLines: string[] = []
  let currentNodes: PageIndexNode[] = []
  let currentSize = 0
  const headerLine = options.docLabel ? `${options.docLabel}\n` : ""
  const headerSize = headerLine.length

  for (const entry of formatted.lines) {
    const entrySize = entry.line.length + 1
    if (currentLines.length > 0 && headerSize + currentSize + entrySize > budget) {
      parts.push({ lines: currentLines, nodes: currentNodes })
      currentLines = []
      currentNodes = []
      currentSize = 0
    }
    currentLines.push(entry.line)
    currentNodes.push(entry.node)
    currentSize += entrySize
  }
  if (currentLines.length > 0) {
    parts.push({ lines: currentLines, nodes: currentNodes })
  }

  const totalParts = Math.max(1, parts.length)
  const requested = Number.isInteger(options.part) ? options.part! : 1
  const current = Math.min(Math.max(requested, 1), totalParts)
  const selected = parts[current - 1]
  return {
    part: current,
    totalParts,
    hasMore: current < totalParts,
    text: `${headerLine}${selected.lines.join("\n")}`.trim(),
    nodes: selected.nodes,
  }
}
