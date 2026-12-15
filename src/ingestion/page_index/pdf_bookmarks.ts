import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PageIndexTocSource } from "../../types"
import { BuiltinPdfParser } from "../parser/builtin_pdf"
import { runBoundedProcess } from "../parser/process"
import type { MutableTreeNode } from "./tree_optimize"

export interface PdfBookmarkEntry {
  title: string
  level: number
  page: number
}

export interface PdfOutlineResult {
  pageCount: number
  outline: PdfBookmarkEntry[]
}

export type BookmarkTier = "IGNORE" | "SKELETON" | "FULL"

export interface ExtractPdfBookmarksOptions {
  command?: string
  commandArgs?: string[]
  scriptPath?: string
  timeoutMs?: number
  outputLimitBytes?: number
  signal?: AbortSignal
}

const REPAIR_SIMILARITY = 0.7
const BACKFILL_DUP_MIN = 3
const BACKFILL_MAX_TITLE = 100
const DEFAULT_OUTLINE_TIMEOUT_MS = 10_000
const DEFAULT_OUTLINE_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024

const GENERIC_TITLE_RE = /^(?:(?:page|slide|folie|document\s+page)\s*)?\d+$/i
const LATEX_SPAN_RE = /\$.*?\$/g
const TOKEN_RE = /[\p{L}\p{N}]+/gu
const ROMAN_RE = /^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/
const DIGIT_RUN_RE = /[0-9]+/g

const ROMAN_VALUES: Record<string, number> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
  d: 500,
  m: 1000,
}

const ROMAN_EXCLUDED = new Set(["di", "div", "li", "liv", "mi", "mix", "xi"])

const CONTENT_UNITS = new Set([
  "chapter",
  "chap",
  "ch",
  "part",
  "pt",
  "section",
  "sec",
  "book",
  "appendix",
  "unit",
  "lesson",
  "章",
  "部",
  "节",
  "篇",
  "卷",
  "第章",
  "第部",
  "第节",
  "第篇",
  "第卷",
])

function isRoman(token: string): boolean {
  return token.length > 0 && ROMAN_RE.test(token) && !ROMAN_EXCLUDED.has(token)
}

function romanToArabic(token: string): string {
  let total = 0
  let prev = 0
  for (let i = token.length - 1; i >= 0; i -= 1) {
    const value = ROMAN_VALUES[token[i]] ?? 0
    total = value < prev ? total - value : total + value
    prev = Math.max(prev, value)
  }
  return String(total)
}

export function normalizeBookmarkTitle(title: string): string {
  const cleaned = title.toLowerCase().replace(LATEX_SPAN_RE, "")
  const tokens = cleaned.match(TOKEN_RE) ?? []
  return tokens.map((token) => (isRoman(token) ? romanToArabic(token) : token)).join("")
}

export function titleTemplate(title: string): string {
  const cleaned = title.toLowerCase().replace(LATEX_SPAN_RE, "")
  const tokens = cleaned.match(TOKEN_RE) ?? []
  return tokens
    .map((token) => (isRoman(token) ? "#" : token.replace(DIGIT_RUN_RE, "#")))
    .join("")
}

function sequenceSimilarity(a: string, b: string): number {
  if (!a.length && !b.length) return 1
  if (!a.length || !b.length) return 0
  if (a === b) return 1

  const queue: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]]
  let matched = 0

  while (queue.length > 0) {
    const [aLo, aHi, bLo, bHi] = queue.pop()!
    let bestI = aLo
    let bestJ = bLo
    let bestSize = 0

    let prev = new Int32Array(bHi - bLo + 1)
    let curr = new Int32Array(bHi - bLo + 1)
    for (let i = aLo; i < aHi; i += 1) {
      curr.fill(0)
      for (let j = bLo; j < bHi; j += 1) {
        if (a[i] === b[j]) {
          const size = prev[j - bLo] + 1
          curr[j - bLo + 1] = size
          if (size > bestSize) {
            bestSize = size
            bestI = i - size + 1
            bestJ = j - size + 1
          }
        }
      }
      const swap = prev
      prev = curr
      curr = swap
    }

    if (bestSize > 0) {
      matched += bestSize
      if (aLo < bestI && bLo < bestJ) {
        queue.push([aLo, bestI, bLo, bestJ])
      }
      if (bestI + bestSize < aHi && bestJ + bestSize < bHi) {
        queue.push([bestI + bestSize, aHi, bestJ + bestSize, bHi])
      }
    }
  }

  return (2 * matched) / (a.length + b.length)
}

export function parseOutlineFromRawExtraction(
  rawExtraction: string | null | undefined
): PdfOutlineResult | null {
  if (!rawExtraction) return null
  try {
    const parsed = JSON.parse(rawExtraction) as {
      version?: unknown
      pageCount?: unknown
      outline?: unknown
    }
    if (
      parsed.version !== 1 ||
      !Number.isInteger(parsed.pageCount) ||
      !Array.isArray(parsed.outline)
    ) {
      return null
    }
    const outline: PdfBookmarkEntry[] = []
    for (const item of parsed.outline) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      if (
        typeof rec.title === "string" &&
        rec.title.trim() &&
        Number.isInteger(rec.level) &&
        Number.isInteger(rec.page) &&
        (rec.page as number) >= 1
      ) {
        outline.push({
          title: rec.title.trim(),
          level: Math.max(1, rec.level as number),
          page: rec.page as number,
        })
      }
    }
    return { pageCount: parsed.pageCount as number, outline }
  } catch {
    return null
  }
}

export function looksLikePdfBuffer(content: Buffer | null | undefined): boolean {
  return Boolean(content && content.length >= 5 && content.subarray(0, 5).equals(Buffer.from("%PDF-")))
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("abort"))
}

export async function extractPdfBookmarks(
  content: Buffer,
  options: ExtractPdfBookmarksOptions = {}
): Promise<PdfOutlineResult> {
  if (!looksLikePdfBuffer(content)) {
    return { pageCount: 0, outline: [] }
  }
  options.signal?.throwIfAborted()

  const command = options.command ?? (process.env.PYTHON_COMMAND?.trim() || "python")
  const scriptPath = options.scriptPath ?? BuiltinPdfParser.defaultScriptPath()
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTLINE_TIMEOUT_MS
  const outputLimitBytes = options.outputLimitBytes ?? DEFAULT_OUTLINE_OUTPUT_LIMIT_BYTES

  const workspace = await mkdtemp(join(tmpdir(), "kefu-rag-pdf-outline-"))
  const sourcePath = join(workspace, "input.pdf")
  try {
    await writeFile(sourcePath, content, { flag: "wx" })
    const raw = await runBoundedProcess({
      command,
      args: [...(options.commandArgs ?? []), scriptPath, "--outline-only", sourcePath],
      cwd: workspace,
      timeoutMs,
      outputLimitBytes,
      signal: options.signal,
    })
    return parseOutlineFromRawExtraction(raw) ?? { pageCount: 0, outline: [] }
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) {
      throw error
    }
    return { pageCount: 0, outline: [] }
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function validateBookmarks(
  entries: readonly PdfBookmarkEntry[],
  pageCount: number
): PdfBookmarkEntry[] {
  if (pageCount < 1) return []
  const kept: PdfBookmarkEntry[] = []
  let lastPage = 0
  for (const entry of entries) {
    if (entry.page < 1 || entry.page > pageCount) continue
    if (entry.page < lastPage) continue
    const title = entry.title.trim()
    if (!title) continue
    kept.push({ title, level: Math.max(1, entry.level), page: entry.page })
    lastPage = entry.page
  }

  const out: PdfBookmarkEntry[] = []
  const stack: number[] = []
  for (const entry of kept) {
    while (stack.length > 0 && stack[stack.length - 1] >= entry.level) {
      stack.pop()
    }
    stack.push(entry.level)
    out.push({ title: entry.title, level: stack.length, page: entry.page })
  }
  return out
}

export function classifyBookmarks(
  entries: readonly PdfBookmarkEntry[],
  pageCount: number
): BookmarkTier {
  if (entries.length < 3) return "IGNORE"

  let generic = 0
  for (const entry of entries) {
    if (GENERIC_TITLE_RE.test(entry.title)) generic += 1
  }
  if (2 * generic >= entries.length) return "IGNORE"

  const templateCounts = new Map<string, number>()
  for (const entry of entries) {
    const template = titleTemplate(entry.title)
    templateCounts.set(template, (templateCounts.get(template) ?? 0) + 1)
  }
  let topTemplate = ""
  let topCount = 0
  for (const [template, count] of templateCounts) {
    if (count > topCount) {
      topTemplate = template
      topCount = count
    }
  }
  const hashCount = (topTemplate.match(/#/g) ?? []).length
  if (
    hashCount > 0 &&
    2 * topCount >= entries.length &&
    (hashCount >= 2 || !CONTENT_UNITS.has(topTemplate.replace(/#/g, "")))
  ) {
    return "IGNORE"
  }

  const distinct = new Set(entries.map((entry) => normalizeBookmarkTitle(entry.title)))
  if (4 * distinct.size <= entries.length) return "IGNORE"

  let maxLevel = 0
  for (const entry of entries) {
    if (entry.level > maxLevel) maxLevel = entry.level
  }
  if (maxLevel >= 2 && entries.length >= Math.max(6, Math.floor(pageCount / 20))) {
    return "FULL"
  }
  return "SKELETON"
}

function makeBookmarkNode(title: string, page: number, sectionPath: string[]): MutableTreeNode {
  return {
    title,
    sectionPath,
    startIndex: page,
    endIndex: page,
    summary: "",
    linkedChunkIds: [],
    nodes: [],
  }
}

function buildBookmarkNodes(entries: readonly PdfBookmarkEntry[]): MutableTreeNode[] {
  const roots: MutableTreeNode[] = []
  const stack: MutableTreeNode[] = []
  for (const entry of entries) {
    while (stack.length >= entry.level) {
      stack.pop()
    }
    const parentPath = stack.length > 0 ? stack[stack.length - 1].sectionPath : []
    const node = makeBookmarkNode(entry.title, entry.page, [...parentPath, entry.title])
    if (stack.length > 0) {
      stack[stack.length - 1].nodes.push(node)
    } else {
      roots.push(node)
    }
    stack.push(node)
  }
  return roots
}

function finalizeBookmarkBounds(roots: MutableTreeNode[], pageCount: number): MutableTreeNode[] {
  const flat: MutableTreeNode[] = []
  const collect = (nodes: MutableTreeNode[], prefix: string[]): void => {
    for (const node of nodes) {
      node.sectionPath = [...prefix, node.title]
      flat.push(node)
      collect(node.nodes, node.sectionPath)
    }
  }
  collect(roots, [])

  for (let i = 0; i < flat.length; i += 1) {
    const start = flat[i].startIndex ?? 1
    const nextStart = i + 1 < flat.length ? (flat[i + 1].startIndex ?? pageCount) : pageCount
    flat[i].startIndex = start
    flat[i].endIndex = Math.max(start, nextStart)
  }

  const promote = (nodes: MutableTreeNode[]): number => {
    let end = 0
    for (const node of nodes) {
      if (node.nodes.length > 0) {
        node.endIndex = Math.max(node.endIndex ?? 1, promote(node.nodes))
      }
      end = Math.max(end, node.endIndex ?? 1)
    }
    return end
  }
  promote(roots)
  return roots
}

function subtreeMaxStart(node: MutableTreeNode): number {
  let deepest = node.startIndex ?? 1
  for (const child of node.nodes) {
    deepest = Math.max(deepest, subtreeMaxStart(child))
  }
  return deepest
}

function sameBookmarkHeading(node: MutableTreeNode, chapter: MutableTreeNode): boolean {
  const nodeNorm = normalizeBookmarkTitle(node.title)
  const chapterNorm = normalizeBookmarkTitle(chapter.title)
  if (!nodeNorm || !chapterNorm) return false
  const nodeStart = node.startIndex ?? 0
  const chapterStart = chapter.startIndex ?? 0
  if (nodeStart === chapterStart + 1) {
    return nodeNorm === chapterNorm
  }
  if (nodeStart !== chapterStart) return false
  return (
    nodeNorm === chapterNorm ||
    nodeNorm.endsWith(chapterNorm) ||
    chapterNorm.endsWith(nodeNorm) ||
    sequenceSimilarity(nodeNorm, chapterNorm) >= REPAIR_SIMILARITY
  )
}

function shallowLeafCopy(node: MutableTreeNode): MutableTreeNode {
  return {
    ...node,
    nodes: [],
  }
}

function absorbNodePayload(target: MutableTreeNode, source: MutableTreeNode): void {
  const seen = new Set(target.linkedChunkIds)
  for (const id of source.linkedChunkIds) {
    if (!seen.has(id)) {
      seen.add(id)
      target.linkedChunkIds.push(id)
    }
  }
  if (source.text && !target.text) {
    target.text = source.text
  } else if (source.text && target.text && !target.text.includes(source.text)) {
    target.text = `${target.text}\n\n${source.text}`
  }
}

function insertByPage(siblings: MutableTreeNode[], node: MutableTreeNode): void {
  const targetStart = node.startIndex ?? 1
  let pos = siblings.length
  for (let i = 0; i < siblings.length; i += 1) {
    if ((siblings[i].startIndex ?? 1) > targetStart) {
      pos = i
      break
    }
  }
  siblings.splice(pos, 0, node)
}

function repairTitles(roots: MutableTreeNode[], entries: readonly PdfBookmarkEntry[]): void {
  const entriesByPage = new Map<number, PdfBookmarkEntry[]>()
  for (const entry of entries) {
    const list = entriesByPage.get(entry.page)
    if (list) list.push(entry)
    else entriesByPage.set(entry.page, [entry])
  }

  const visit = (node: MutableTreeNode): void => {
    const start = node.startIndex
    if (start !== null) {
      const nodeNorm = normalizeBookmarkTitle(node.title)
      let best: PdfBookmarkEntry | null = null
      let bestRatio = REPAIR_SIMILARITY
      for (const entry of entriesByPage.get(start) ?? []) {
        const entryNorm = normalizeBookmarkTitle(entry.title)
        if (!nodeNorm || !entryNorm) continue
        if (nodeNorm.endsWith(entryNorm) || entryNorm.endsWith(nodeNorm)) continue
        const ratio = sequenceSimilarity(nodeNorm, entryNorm)
        if (ratio >= bestRatio) {
          best = entry
          bestRatio = ratio
        }
      }
      if (best) {
        node.title = best.title
      }
    }
    for (const child of node.nodes) visit(child)
  }

  for (const root of roots) visit(root)
}

function findEntryNode(root: MutableTreeNode, entry: PdfBookmarkEntry): MutableTreeNode | null {
  const entryNorm = normalizeBookmarkTitle(entry.title)
  const visit = (node: MutableTreeNode): MutableTreeNode | null => {
    if (node.startIndex !== null && Math.abs(node.startIndex - entry.page) <= 1) {
      const nodeNorm = normalizeBookmarkTitle(node.title)
      if (
        entryNorm &&
        nodeNorm &&
        (nodeNorm.endsWith(entryNorm) ||
          entryNorm.endsWith(nodeNorm) ||
          sequenceSimilarity(nodeNorm, entryNorm) >= REPAIR_SIMILARITY)
      ) {
        return node
      }
    }
    for (const child of node.nodes) {
      const found = visit(child)
      if (found) return found
    }
    return null
  }
  return visit(root)
}

function titleAppearsInText(entry: PdfBookmarkEntry, pageNorms: readonly string[]): boolean {
  const norm = normalizeBookmarkTitle(entry.title)
  if (!norm) return false
  const windowStart = Math.max(0, entry.page - 2)
  const windowEnd = Math.min(pageNorms.length, entry.page + 1)
  for (let pos = windowStart; pos < windowEnd; pos += 1) {
    if (pageNorms[pos].includes(norm)) return true
  }
  return false
}

export function mergeBookmarkSkeleton(
  detectedRoots: MutableTreeNode[],
  entries: readonly PdfBookmarkEntry[],
  pageCount: number,
  pageTexts?: readonly string[]
): MutableTreeNode[] {
  const chapters = entries.filter((entry) => entry.level === 1)
  if (chapters.length === 0) return detectedRoots
  if (pageTexts && pageTexts.length > 0) {
    repairTitles(detectedRoots, entries)
  }

  const chapterNodes = chapters.map((entry) =>
    makeBookmarkNode(entry.title, entry.page, [entry.title])
  )
  const rangeEnd = chapters.map((_, idx) =>
    idx + 1 < chapters.length ? chapters[idx + 1].page : pageCount + 1
  )

  const chapterIndexFor = (page: number): number | null => {
    let found: number | null = null
    for (let i = 0; i < chapters.length; i += 1) {
      if (page >= chapters[i].page) found = i
      else break
    }
    return found
  }

  const front: MutableTreeNode[] = []
  const place = (node: MutableTreeNode): void => {
    const start = node.startIndex ?? 1
    const children = node.nodes
    const idx = chapterIndexFor(start)
    if (idx === null) {
      if (subtreeMaxStart(node) < chapters[0].page) {
        front.push(node)
      } else {
        front.push(shallowLeafCopy(node))
        for (const child of children) place(child)
      }
      return
    }
    const target = chapterNodes[idx]
    if (subtreeMaxStart(node) < rangeEnd[idx]) {
      if (sameBookmarkHeading(node, target)) {
        absorbNodePayload(target, node)
        target.nodes.push(...children)
      } else {
        target.nodes.push(node)
      }
      return
    }
    if (sameBookmarkHeading(node, target)) {
      absorbNodePayload(target, node)
    } else {
      target.nodes.push(shallowLeafCopy(node))
    }
    for (const child of children) place(child)
  }

  for (const root of detectedRoots) place(root)

  if (pageTexts && pageTexts.length > 0) {
    const pageNorms = pageTexts.map((text) => normalizeBookmarkTitle(text ?? ""))
    const nodeForEntry = new Map<number, MutableTreeNode>()
    let chapterPos = 0
    const stack: Array<[number, number]> = []

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      while (stack.length > 0 && stack[stack.length - 1][0] >= entry.level) {
        stack.pop()
      }
      const parentIndex = stack.length > 0 ? stack[stack.length - 1][1] : null
      stack.push([entry.level, index])

      if (entry.level === 1) {
        nodeForEntry.set(index, chapterNodes[chapterPos])
        chapterPos += 1
        continue
      }
      const idx = chapterIndexFor(entry.page)
      if (idx === null) continue
      const existing = findEntryNode(chapterNodes[idx], entry)
      if (existing) {
        nodeForEntry.set(index, existing)
        continue
      }
      if (GENERIC_TITLE_RE.test(entry.title)) continue
      if (!titleAppearsInText(entry, pageNorms)) continue

      const parent =
        parentIndex !== null && nodeForEntry.has(parentIndex)
          ? nodeForEntry.get(parentIndex)!
          : chapterNodes[idx]
      const node = makeBookmarkNode(entry.title, entry.page, [...parent.sectionPath, entry.title])
      insertByPage(parent.nodes, node)
      nodeForEntry.set(index, node)
    }
  }

  return finalizeBookmarkBounds([...front, ...chapterNodes], pageCount)
}

export function mergeBookmarkTree(
  detectedRoots: MutableTreeNode[],
  entries: readonly PdfBookmarkEntry[],
  pageCount: number
): MutableTreeNode[] {
  const roots = buildBookmarkNodes(entries)
  const flat: MutableTreeNode[] = []
  const collect = (nodes: MutableTreeNode[]): void => {
    for (const node of nodes) {
      flat.push(node)
      collect(node.nodes)
    }
  }
  collect(roots)
  if (flat.length === 0) return detectedRoots

  const rangeEnd = flat.map((_, pos) =>
    pos + 1 < flat.length ? (flat[pos + 1].startIndex ?? pageCount + 1) : pageCount + 1
  )

  const anchorIndexFor = (page: number): number | null => {
    let idx: number | null = null
    for (let pos = 0; pos < flat.length; pos += 1) {
      if (page >= (flat[pos].startIndex ?? 1)) idx = pos
      else break
    }
    return idx
  }

  const titleCounts = new Map<string, number>()
  const countTitles = (nodes: MutableTreeNode[]): void => {
    for (const node of nodes) {
      const norm = normalizeBookmarkTitle(node.title)
      if (norm) titleCounts.set(norm, (titleCounts.get(norm) ?? 0) + 1)
      countTitles(node.nodes)
    }
  }
  countTitles(detectedRoots)

  const isFilteredOut = (node: MutableTreeNode): boolean => {
    const norm = normalizeBookmarkTitle(node.title)
    if (norm && (titleCounts.get(norm) ?? 0) >= BACKFILL_DUP_MIN) return true
    return node.title.length > BACKFILL_MAX_TITLE
  }

  const prune = (nodes: MutableTreeNode[]): MutableTreeNode[] => {
    const kept: MutableTreeNode[] = []
    for (const node of nodes) {
      const children = prune(node.nodes)
      if (isFilteredOut(node)) {
        kept.push(...children)
      } else {
        node.nodes = children
        kept.push(node)
      }
    }
    return kept
  }

  const front: MutableTreeNode[] = []
  const place = (node: MutableTreeNode): void => {
    const start = node.startIndex ?? 1
    const children = node.nodes
    const idx = anchorIndexFor(start)
    if (idx === null) {
      if (subtreeMaxStart(node) < (flat[0].startIndex ?? 1)) {
        front.push(node)
      } else {
        front.push(shallowLeafCopy(node))
        for (const child of children) place(child)
      }
      return
    }
    const target = flat[idx]
    if (subtreeMaxStart(node) < rangeEnd[idx]) {
      if (sameBookmarkHeading(node, target)) {
        absorbNodePayload(target, node)
        for (const child of children) insertByPage(target.nodes, child)
      } else {
        insertByPage(target.nodes, node)
      }
      return
    }
    if (sameBookmarkHeading(node, target)) {
      absorbNodePayload(target, node)
    } else {
      insertByPage(target.nodes, shallowLeafCopy(node))
    }
    for (const child of children) place(child)
  }

  for (const root of prune(detectedRoots)) place(root)
  return finalizeBookmarkBounds([...front, ...roots], pageCount)
}

export function applyEmbeddedBookmarks(
  detectedRoots: MutableTreeNode[],
  rawEntries: readonly PdfBookmarkEntry[],
  pageCount: number,
  pageTexts?: readonly string[]
): { roots: MutableTreeNode[]; tocSource: PageIndexTocSource; tier: BookmarkTier } {
  const entries = validateBookmarks(rawEntries, pageCount)
  const tier = classifyBookmarks(entries, pageCount)
  if (tier === "FULL") {
    return {
      roots: mergeBookmarkTree(detectedRoots, entries, pageCount),
      tocSource: "bookmarks",
      tier,
    }
  }
  if (tier === "SKELETON") {
    return {
      roots: mergeBookmarkSkeleton(detectedRoots, entries, pageCount, pageTexts),
      tocSource: "hybrid",
      tier,
    }
  }
  return {
    roots: detectedRoots,
    tocSource: "headings",
    tier,
  }
}
