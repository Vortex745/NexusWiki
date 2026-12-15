import type { PageIndexSummaryKind } from "../../types"

export interface MutableTreeNode {
  title: string
  nodeId?: string
  sectionPath: string[]
  startIndex: number | null
  endIndex: number | null
  summary: string
  summaryKind?: PageIndexSummaryKind
  keyItems?: string[]
  linkedChunkIds: string[]
  text?: string
  nodes: MutableTreeNode[]
  samePageMerged?: boolean
}

export const ROUTING_COST = 1
const INTRO_SUFFIX = " (intro)"
const TITLE_MAX_CHARS = 200
const HAN_KANA_RE = /([\u3005-\u3007\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3005-\u3007\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g

export function normalizeHeadingText(text: string): string {
  const folded = (text ?? "").normalize("NFKC").toLowerCase()
  const spaced = folded.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()
  return spaced.replace(HAN_KANA_RE, "$1")
}

export function introTitle(title: string | undefined): string {
  const trimmed = (title ?? "").trim()
  if (trimmed && !trimmed.endsWith(INTRO_SUFFIX)) {
    return `${trimmed}${INTRO_SUFFIX}`
  }
  return trimmed || "Intro"
}

export function isIntroNode(parent: MutableTreeNode, child: MutableTreeNode): boolean {
  return (
    child.startIndex !== null &&
    child.startIndex === parent.startIndex &&
    child.title === introTitle(parent.title)
  )
}

export function flattenTree(
  roots: readonly MutableTreeNode[],
  parent: MutableTreeNode | null = null
): Array<{ node: MutableTreeNode; parent: MutableTreeNode | null }> {
  const out: Array<{ node: MutableTreeNode; parent: MutableTreeNode | null }> = []
  const walk = (nodes: readonly MutableTreeNode[], currentParent: MutableTreeNode | null): void => {
    for (const node of nodes) {
      out.push({ node, parent: currentParent })
      if (node.nodes.length > 0) {
        walk(node.nodes, node)
      }
    }
  }
  walk(roots, parent)
  return out
}

export function isFrontier(node: MutableTreeNode): boolean {
  return node.nodes.length === 0
}

export function subtreeEnd(node: MutableTreeNode): number {
  let end = node.endIndex ?? node.startIndex ?? 1
  for (const { node: desc } of flattenTree(node.nodes, node)) {
    const descEnd = desc.endIndex ?? desc.startIndex ?? 1
    if (descEnd > end) end = descEnd
  }
  return end
}

export function pagesOf(node: MutableTreeNode): Set<number> {
  const start = node.startIndex ?? 1
  const end = Math.max(start, subtreeEnd(node))
  const pages = new Set<number>()
  for (let p = start; p <= end; p += 1) pages.add(p)
  return pages
}

export function nodeSpanPages(node: MutableTreeNode): number {
  const start = node.startIndex ?? 1
  return Math.max(1, subtreeEnd(node) - start + 1)
}

export function residualPages(node: MutableTreeNode): number {
  if (node.nodes.length === 0) return nodeSpanPages(node)
  const own = pagesOf(node)
  for (const child of node.nodes) {
    for (const p of pagesOf(child)) own.delete(p)
  }
  return own.size
}

export function treeCost(node: MutableTreeNode, routing = ROUTING_COST): number {
  if (isFrontier(node)) return nodeSpanPages(node)
  const branches = node.nodes.map((child) => treeCost(child, routing))
  const residual = residualPages(node)
  if (residual > 0) branches.push(residual)
  return routing + Math.max(...branches)
}

export function frontierCosts(
  node: MutableTreeNode,
  distance = 0
): Array<{ distance: number; pages: number }> {
  if (isFrontier(node)) {
    return [{ distance, pages: nodeSpanPages(node) }]
  }
  const entries: Array<{ distance: number; pages: number }> = []
  const residual = residualPages(node)
  if (residual > 0) {
    entries.push({ distance: distance + 1, pages: residual })
  }
  for (const child of node.nodes) {
    entries.push(...frontierCosts(child, distance + 1))
  }
  return entries
}

export function treeCostViaFrontier(node: MutableTreeNode, routing = ROUTING_COST): number {
  const entries = frontierCosts(node)
  if (entries.length === 0) return 0
  return Math.max(...entries.map((entry) => entry.distance * routing + entry.pages))
}

export function worstCaseSearchComplexity(
  roots: readonly MutableTreeNode[],
  rootDepth = 1,
  routing = ROUTING_COST
): number {
  if (roots.length === 0) return 0
  let worst = 0
  const visit = (node: MutableTreeNode, depth: number): void => {
    if (isFrontier(node)) {
      worst = Math.max(worst, depth * routing + nodeSpanPages(node))
      return
    }
    for (const child of node.nodes) visit(child, depth + 1)
    const residual = residualPages(node)
    if (residual > 0) {
      worst = Math.max(worst, (depth + 1) * routing + residual)
    }
  }
  for (const root of roots) visit(root, rootDepth)
  return worst
}

export function headingAtPageStart(
  pageLines: readonly (readonly string[])[] | undefined,
  pageNo: number,
  heading: string
): boolean {
  if (!pageLines || pageNo < 1 || pageNo > pageLines.length) return false
  const lines = pageLines[pageNo - 1]
  const key = normalizeHeadingText(heading)
  if (!lines || lines.length === 0 || !key || !/[\p{L}]/u.test(key)) return false
  const starts = lines.map((line) => `${normalizeHeadingText(line)} `.startsWith(`${key} `))
  return starts[0] && !starts.slice(1).some(Boolean)
}

export function addPrefaceNode(
  roots: MutableTreeNode[],
  pageLines?: readonly (readonly string[])[]
): void {
  if (roots.length === 0) return
  const firstStart = roots[0].startIndex
  if (firstStart === null || firstStart <= 1) return
  const opens = headingAtPageStart(pageLines, firstStart, roots[0].title)
  const end = Math.max(1, firstStart - (opens ? 1 : 0))
  roots.unshift({
    title: "Preface",
    sectionPath: ["Preface"],
    startIndex: 1,
    endIndex: end,
    summary: "",
    linkedChunkIds: [],
    nodes: [],
  })
}

export function addIntroNodes(
  roots: MutableTreeNode[],
  pageLines?: readonly (readonly string[])[]
): void {
  for (const { node } of flattenTree(roots)) {
    if (node.nodes.length === 0 || node.startIndex === null || node.endIndex === null) continue
    const firstChild = node.nodes[0]
    if (firstChild.startIndex === null || firstChild.startIndex <= node.startIndex) continue
    const opens = headingAtPageStart(pageLines, firstChild.startIndex, firstChild.title)
    const end = Math.max(
      node.startIndex,
      Math.min(node.endIndex, firstChild.startIndex - (opens ? 1 : 0))
    )
    const title = introTitle(node.title)
    node.nodes.unshift({
      title,
      sectionPath: [...node.sectionPath, title],
      startIndex: node.startIndex,
      endIndex: end,
      summary: "",
      linkedChunkIds: [],
      nodes: [],
    })
  }
}

function pageLabel(node: MutableTreeNode): string {
  const start = node.startIndex ?? 1
  const end = subtreeEnd(node)
  return start === end ? `p.${start}` : `p.${start}-${end}`
}

function unionTitle(titles: readonly string[], node: MutableTreeNode): string {
  const joined = titles.filter(Boolean).join("; ")
  if (!joined || joined.length > TITLE_MAX_CHARS) return pageLabel(node)
  return joined
}

function mergeUniqueStrings(target: string[], incoming: readonly string[]): void {
  const seen = new Set(target)
  for (const item of incoming) {
    if (!seen.has(item)) {
      seen.add(item)
      target.push(item)
    }
  }
}

export function mergeSamePage(roots: MutableTreeNode[]): boolean {
  let changed = false

  const visit = (nodes: MutableTreeNode[]): void => {
    const groups = new Map<string, MutableTreeNode[]>()
    for (const node of nodes) {
      visit(node.nodes)
      if (isFrontier(node) && node.startIndex !== null) {
        const key = `${node.startIndex}:${subtreeEnd(node)}`
        const list = groups.get(key)
        if (list) list.push(node)
        else groups.set(key, [node])
      }
    }

    const droppedSet = new Set<MutableTreeNode>()
    for (const group of groups.values()) {
      if (group.length < 2) continue
      const [keeper] = group
      const titles: string[] = []
      const textParts: string[] = []
      for (const node of group) {
        titles.push(node.title)
        if (node.keyItems) titles.push(...node.keyItems)
        if (node !== keeper) {
          mergeUniqueStrings(keeper.linkedChunkIds, node.linkedChunkIds)
          droppedSet.add(node)
        }
        if (node.text?.trim()) textParts.push(node.text.trim())
      }
      keeper.keyItems = titles
      keeper.title = unionTitle(titles, keeper)
      keeper.samePageMerged = true
      if (textParts.length > 0) {
        keeper.text = [...new Set(textParts)].join("\n\n")
      }
      changed = true
    }

    if (droppedSet.size > 0) {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        if (droppedSet.has(nodes[i])) nodes.splice(i, 1)
      }
    }
  }

  visit(roots)
  return changed
}

export function mergeByCost(roots: MutableTreeNode[], routing = ROUTING_COST): boolean {
  let changed = false

  const visit = (node: MutableTreeNode): void => {
    if (isFrontier(node)) return
    for (const child of node.nodes) {
      visit(child)
    }
    if (isFrontier(node) || node.startIndex === null) return

    const cost = treeCost(node, routing)
    const span = nodeSpanPages(node)
    if (span <= cost) {
      const titles: string[] = [...(node.keyItems ?? [])]
      const textParts: string[] = node.text?.trim() ? [node.text.trim()] : []
      for (const { node: desc, parent } of flattenTree(node.nodes, node)) {
        if (!isIntroNode(parent ?? node, desc)) {
          titles.push(desc.title)
        }
        if (desc.keyItems) titles.push(...desc.keyItems)
        mergeUniqueStrings(node.linkedChunkIds, desc.linkedChunkIds)
        if (desc.text?.trim()) textParts.push(desc.text.trim())
      }
      node.endIndex = subtreeEnd(node)
      node.nodes = []
      if (titles.length > 0) {
        node.keyItems = [...new Set(titles)]
      }
      if (textParts.length > 0) {
        node.text = [...new Set(textParts)].join("\n\n")
      }
      changed = true
    }
  }

  for (const root of roots) visit(root)
  return changed
}

export function optimizeTreeDeterministic(
  roots: MutableTreeNode[],
  options: { routing?: number } = {}
): { changed: boolean } {
  const routing = options.routing ?? ROUTING_COST
  const hasPages = flattenTree(roots).every(({ node }) => node.startIndex !== null && node.endIndex !== null)
  if (!hasPages || roots.length === 0) return { changed: false }

  const before = mergeSamePage(roots)
  const merged = mergeByCost(roots, routing)
  const after = merged ? mergeSamePage(roots) : false
  return { changed: before || merged || after }
}

export function validateTree(roots: readonly MutableTreeNode[], pageCount: number): string[] {
  const issues: string[] = []
  for (const { node, parent } of flattenTree(roots)) {
    const start = node.startIndex
    const end = node.endIndex
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      issues.push(`[${node.nodeId ?? node.title}] non-integer page range ${start}-${end}`)
      continue
    }
    if (start! < 1 || start! > pageCount) {
      issues.push(`[${node.nodeId ?? node.title}] startIndex ${start} outside 1-${pageCount}`)
    }
    if (end! < 1 || end! > pageCount) {
      issues.push(`[${node.nodeId ?? node.title}] endIndex ${end} outside 1-${pageCount}`)
    }
    if (start! > end!) {
      issues.push(`[${node.nodeId ?? node.title}] startIndex ${start} > endIndex ${end}`)
    }
    if (parent && Number.isInteger(parent.startIndex) && start! < parent.startIndex!) {
      issues.push(
        `[${node.nodeId ?? node.title}] startIndex ${start} precedes parent start ${parent.startIndex}`
      )
    }
  }

  const checkOrdering = (nodes: readonly MutableTreeNode[]): void => {
    let previous: number | null = null
    for (const node of nodes) {
      if (Number.isInteger(node.startIndex)) {
        if (previous !== null && node.startIndex! < previous) {
          issues.push(
            `[${node.nodeId ?? node.title}] startIndex ${node.startIndex} precedes sibling ${previous}`
          )
        }
        previous = node.startIndex
      }
      if (node.nodes.length > 0) checkOrdering(node.nodes)
    }
  }
  checkOrdering(roots)

  const covered = new Set<number>()
  for (const { node } of flattenTree(roots)) {
    if (Number.isInteger(node.startIndex) && Number.isInteger(node.endIndex)) {
      for (let p = node.startIndex!; p <= node.endIndex!; p += 1) {
        covered.add(p)
      }
    }
  }
  const gaps: number[] = []
  for (let p = 1; p <= pageCount; p += 1) {
    if (!covered.has(p)) gaps.push(p)
  }
  if (gaps.length > 0) {
    issues.push(`pages covered by no node: ${gaps.join(",")}`)
  }

  return issues
}
