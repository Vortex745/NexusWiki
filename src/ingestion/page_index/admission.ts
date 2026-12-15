import { noul, type TypeSafeClient } from "@typesafe-ai/sdk"
import { z } from "zod"
import type { Chunk, Document } from "../../types"
import type { PdfBookmarkEntry } from "./pdf_bookmarks"
import { estimateTokens } from "./summarizer"
import { extractChunkPages } from "./tree_builder"

export const DEFAULT_PAGEINDEX_MIN_CHARS = 3_000
export const DEFAULT_PAGEINDEX_AUTO_CHARS = 8_000
export const DEFAULT_PAGEINDEX_MAX_TABLE_RATIO = 0.75
export const DEFAULT_PAGEINDEX_MIN_SECTIONS = 2
export const DEFAULT_PAGEINDEX_MIN_PAGES = 3
export const DEFAULT_PAGEINDEX_ADMISSION_TIMEOUT_MS = 10_000

const EXCERPT_CHARS = 600
const MAX_HEADING_SAMPLES = 15

export type PageIndexAdmissionDecisionKind = "rag_only" | "rag_and_pageindex"

export interface DocumentPageIndexProfile {
  charCount: number
  estimatedTokens: number
  childChunkCount: number
  pageCount: number
  distinctSectionCount: number
  tableBlockRatio: number
  hasEmbeddedBookmarks: boolean
  headingsSample: string[]
  openingExcerpt: string
  middleExcerpt: string
}

export interface PageIndexAdmissionPolicy {
  minChars?: number
  autoChars?: number
  maxTableRatio?: number
  minSections?: number
  minPages?: number
  useTypeSafe?: boolean
  grayZoneFallbackPreference?: "speed" | "recall"
}

export interface PageIndexTypeSafeTarget {
  client: Pick<TypeSafeClient, "systemOne">
  model: string
  timeoutMs?: number
}

export type PageIndexTypeSafeResolver = (tenantId?: string) => PageIndexTypeSafeTarget | null

export interface PageIndexAdmissionTypeSafeVerdict {
  hasNavigableHierarchy: number
  benefitsFromSectionLookup: number
  actualModel?: string
}

export interface PageIndexAdmissionResult {
  decision: PageIndexAdmissionDecisionKind
  reason: string
  decidedBy: "code" | "typesafe" | "code_fallback"
  profile: DocumentPageIndexProfile
  typesafeVerdict?: PageIndexAdmissionTypeSafeVerdict
  typesafeError?: string
}

export interface ProfileDocumentOptions {
  bookmarks?: readonly PdfBookmarkEntry[]
  pageCount?: number
}

export interface ResolvePageIndexAdmissionOptions extends ProfileDocumentOptions {
  policy?: PageIndexAdmissionPolicy
  tenantId?: string
  typesafe?: PageIndexTypeSafeTarget | null
  signal?: AbortSignal
}

let configuredTypeSafeResolver: PageIndexTypeSafeResolver | undefined
let configuredAdmissionPolicy: PageIndexAdmissionPolicy | undefined

export function configurePageIndexTypeSafeResolver(
  resolver: PageIndexTypeSafeResolver | undefined
): void {
  configuredTypeSafeResolver = resolver
}

export function resolvePageIndexTypeSafe(tenantId?: string): PageIndexTypeSafeTarget | null {
  if (!configuredTypeSafeResolver) return null
  return configuredTypeSafeResolver(tenantId)
}

export function configurePageIndexAdmissionPolicy(
  policy: PageIndexAdmissionPolicy | undefined
): void {
  configuredAdmissionPolicy = policy
}

export function resolveConfiguredPageIndexAdmissionPolicy(
  env: NodeJS.ProcessEnv = process.env
): PageIndexAdmissionPolicy | undefined {
  if (configuredAdmissionPolicy) return configuredAdmissionPolicy
  const hasExplicitEnv =
    env.PAGEINDEX_MIN_CHARS !== undefined ||
    env.PAGEINDEX_AUTO_CHARS !== undefined ||
    env.PAGEINDEX_MAX_TABLE_RATIO !== undefined ||
    env.PAGEINDEX_ADMISSION_USE_TYPESAFE !== undefined
  if (!hasExplicitEnv) return undefined

  const minChars = parseOptionalNonNegativeInt(env.PAGEINDEX_MIN_CHARS)
  const autoChars = parseOptionalNonNegativeInt(env.PAGEINDEX_AUTO_CHARS)
  const maxTableRatio = parseOptionalRatio(env.PAGEINDEX_MAX_TABLE_RATIO)
  const useTypeSafe =
    env.PAGEINDEX_ADMISSION_USE_TYPESAFE !== undefined
      ? env.PAGEINDEX_ADMISSION_USE_TYPESAFE !== "0" &&
        env.PAGEINDEX_ADMISSION_USE_TYPESAFE.toLowerCase() !== "false"
      : undefined
  return {
    ...(minChars !== undefined ? { minChars } : {}),
    ...(autoChars !== undefined ? { autoChars } : {}),
    ...(maxTableRatio !== undefined ? { maxTableRatio } : {}),
    ...(useTypeSafe !== undefined ? { useTypeSafe } : {}),
  }
}

function parseOptionalNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const value = Number(raw.trim())
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

function parseOptionalRatio(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const value = Number(raw.trim())
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
}

export const PAGEINDEX_ADMISSION_QUESTIONS = {
  has_navigable_hierarchy: noul(
    "Does this document organize its content into distinct topical sections or chapters that a reader can navigate as an outline?",
    {
      true: "The document is organized into multi-section topical chapters, clauses, or modules such as a manual, handbook, policy guide, contract, technical specification, or book.",
      false: "The document is a flat list of independent Q&A items, release changelog entries, a tabular spreadsheet or financial report, chat logs, event logs, or a single short memo without navigable sections.",
    }
  ),
  benefits_from_section_lookup: noul(
    "Would a reader answering questions about this document frequently need to locate a whole section, chapter, or clause block rather than matching one isolated fact?",
    {
      true: "Questions about this document commonly require reading an entire policy section, multi-paragraph procedure, contract article, or chapter context.",
      false: "Questions about this document are normally answered by matching one short fact, one Q&A entry, one changelog item, one table row, or one log message.",
    }
  ),
}

const noulSchema = z.object({
  type: z.literal("noul"),
  noul: z.number().finite().min(0).max(1),
})

const admissionResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.object({
    has_navigable_hierarchy: noulSchema,
    benefits_from_section_lookup: noulSchema,
  }),
})

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === "AbortError" || error.name === "APIUserAbortError"
}

function normalizeSectionPath(chunk: Chunk): string[] {
  if (!Array.isArray(chunk.metadata.sectionPath)) return []
  return (chunk.metadata.sectionPath as unknown[])
    .map((part) => (typeof part === "string" ? part.trim() : typeof part === "number" ? String(part) : ""))
    .filter(Boolean)
}

function estimateMarkdownTableRatio(chunks: readonly Chunk[]): number {
  let totalLines = 0
  let pipeTableLines = 0
  for (const chunk of chunks) {
    for (const raw of chunk.content.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      totalLines += 1
      if ((line.startsWith("|") && line.endsWith("|")) || (line.split("|").length >= 4)) {
        pipeTableLines += 1
      }
    }
  }
  return totalLines > 0 ? pipeTableLines / totalLines : 0
}

export function profileDocumentForPageIndex(
  doc: Pick<Document, "title" | "content" | "fileName" | "mimeType">,
  chunks: readonly Chunk[],
  options: ProfileDocumentOptions = {}
): DocumentPageIndexProfile {
  const indexChunks = chunks.filter((chunk) => chunk.metadata.kind !== "parent")
  const orderedChildren = indexChunks.length > 0 ? indexChunks : chunks

  let charCount = 0
  let estimatedTokens = 0
  let maxPage = options.pageCount ?? 0
  const sectionSet = new Set<string>()
  const headingsSample: string[] = []
  const seenBlocks = new Map<string, string>()

  const pushHeading = (label: string) => {
    const clean = label.trim()
    if (!clean || sectionSet.has(clean)) return
    sectionSet.add(clean)
    if (headingsSample.length < MAX_HEADING_SAMPLES) {
      headingsSample.push(clean)
    }
  }

  for (const bm of options.bookmarks ?? []) {
    pushHeading(bm.title)
  }

  for (const chunk of orderedChildren) {
    const text = chunk.content.trim()
    charCount += text.length
    estimatedTokens += estimateTokens(text)

    for (const page of extractChunkPages(chunk)) {
      if (page > maxPage) maxPage = page
    }

    const sectionPath = normalizeSectionPath(chunk)
    if (sectionPath.length > 0) {
      pushHeading(sectionPath.join(" / "))
    }

    const blocks = chunk.metadata.normalizedBlocks
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue
        const rec = block as { id?: unknown; type?: unknown }
        const id = typeof rec.id === "string" ? rec.id : `anon-${seenBlocks.size}`
        const type = typeof rec.type === "string" ? rec.type : "paragraph"
        if (!seenBlocks.has(id)) seenBlocks.set(id, type)
      }
    }
  }

  if (charCount === 0 && doc.content.trim().length > 0) {
    const fallback = doc.content.trim()
    charCount = fallback.length
    estimatedTokens = estimateTokens(fallback)
  }

  let tableBlockRatio = 0
  if (seenBlocks.size > 0) {
    let tableBlocks = 0
    for (const type of seenBlocks.values()) {
      if (type === "table") tableBlocks += 1
    }
    tableBlockRatio = Number((tableBlocks / seenBlocks.size).toFixed(3))
  } else {
    const fileLower = (doc.fileName ?? "").toLowerCase()
    const mimeLower = (doc.mimeType ?? "").toLowerCase()
    const looksTabularFile =
      fileLower.endsWith(".xlsx") ||
      fileLower.endsWith(".xls") ||
      fileLower.endsWith(".csv") ||
      mimeLower.includes("spreadsheet") ||
      mimeLower.includes("csv")
    if (looksTabularFile) {
      tableBlockRatio = Number(Math.max(estimateMarkdownTableRatio(orderedChildren), 0.85).toFixed(3))
    } else {
      tableBlockRatio = Number(estimateMarkdownTableRatio(orderedChildren).toFixed(3))
    }
  }

  const joinedTexts = orderedChildren.map((chunk) => chunk.content.trim()).filter(Boolean)
  const fullPreviewSource = joinedTexts.length > 0 ? joinedTexts.join("\n") : doc.content.trim()
  const openingExcerpt = fullPreviewSource.slice(0, EXCERPT_CHARS)
  const middleStart =
    fullPreviewSource.length > EXCERPT_CHARS * 2
      ? Math.floor((fullPreviewSource.length - EXCERPT_CHARS) / 2)
      : -1
  const middleExcerpt =
    middleStart >= 0 ? fullPreviewSource.slice(middleStart, middleStart + EXCERPT_CHARS) : ""

  return {
    charCount,
    estimatedTokens,
    childChunkCount: indexChunks.length,
    pageCount: maxPage,
    distinctSectionCount: sectionSet.size,
    tableBlockRatio,
    hasEmbeddedBookmarks: (options.bookmarks?.length ?? 0) > 0,
    headingsSample,
    openingExcerpt,
    middleExcerpt,
  }
}

function normalizedPolicy(policy?: PageIndexAdmissionPolicy) {
  const minChars = policy?.minChars ?? DEFAULT_PAGEINDEX_MIN_CHARS
  const autoChars = Math.max(policy?.autoChars ?? DEFAULT_PAGEINDEX_AUTO_CHARS, minChars)
  return {
    minChars,
    autoChars,
    maxTableRatio: policy?.maxTableRatio ?? DEFAULT_PAGEINDEX_MAX_TABLE_RATIO,
    minSections: policy?.minSections ?? DEFAULT_PAGEINDEX_MIN_SECTIONS,
    minPages: policy?.minPages ?? DEFAULT_PAGEINDEX_MIN_PAGES,
    useTypeSafe: policy?.useTypeSafe ?? true,
    grayZoneFallbackPreference: policy?.grayZoneFallbackPreference ?? "speed",
  }
}

export function evaluatePageIndexAdmission(
  profile: DocumentPageIndexProfile,
  policy?: PageIndexAdmissionPolicy,
  jevState?: { verdict?: PageIndexAdmissionTypeSafeVerdict; error?: string }
): PageIndexAdmissionResult {
  const cfg = normalizedPolicy(policy)

  if (cfg.minChars === 0) {
    return {
      decision: "rag_and_pageindex",
      reason: "admission:gate_disabled",
      decidedBy: "code",
      profile,
    }
  }

  if (profile.charCount < cfg.minChars) {
    return {
      decision: "rag_only",
      reason: "admission:below_min_chars",
      decidedBy: "code",
      profile,
    }
  }

  if (!profile.hasEmbeddedBookmarks && profile.tableBlockRatio >= cfg.maxTableRatio) {
    return {
      decision: "rag_only",
      reason: "admission:tabular_dominant",
      decidedBy: "code",
      profile,
    }
  }

  const clearlyStructuredLong =
    profile.charCount >= cfg.autoChars &&
    (profile.hasEmbeddedBookmarks ||
      profile.distinctSectionCount >= Math.max(3, cfg.minSections) ||
      profile.pageCount >= Math.max(5, cfg.minPages))

  if (clearlyStructuredLong) {
    return {
      decision: "rag_and_pageindex",
      reason: "admission:long_structured_auto",
      decidedBy: "code",
      profile,
    }
  }

  if (jevState?.verdict) {
    const { hasNavigableHierarchy, benefitsFromSectionLookup } = jevState.verdict
    if (hasNavigableHierarchy >= 0.7 && benefitsFromSectionLookup >= 0.5) {
      return {
        decision: "rag_and_pageindex",
        reason: "admission:typesafe_structured",
        decidedBy: "typesafe",
        profile,
        typesafeVerdict: jevState.verdict,
      }
    }
    if (hasNavigableHierarchy <= 0.3 || benefitsFromSectionLookup <= 0.3) {
      return {
        decision: "rag_only",
        reason: "admission:typesafe_flat",
        decidedBy: "typesafe",
        profile,
        typesafeVerdict: jevState.verdict,
      }
    }
    const uncertainPass = profile.distinctSectionCount >= 3 || profile.pageCount >= 4
    return {
      decision: uncertainPass ? "rag_and_pageindex" : "rag_only",
      reason: uncertainPass
        ? "admission:typesafe_uncertain_structure_pass"
        : "admission:typesafe_uncertain_rag_only",
      decidedBy: "typesafe",
      profile,
      typesafeVerdict: jevState.verdict,
    }
  }

  const fallbackPass =
    cfg.grayZoneFallbackPreference === "recall"
      ? profile.hasEmbeddedBookmarks ||
        profile.distinctSectionCount >= cfg.minSections ||
        profile.pageCount >= cfg.minPages
      : profile.hasEmbeddedBookmarks ||
        profile.distinctSectionCount >= Math.max(3, cfg.minSections) ||
        profile.pageCount >= Math.max(4, cfg.minPages)

  return {
    decision: fallbackPass ? "rag_and_pageindex" : "rag_only",
    reason: jevState?.error
      ? "admission:typesafe_error_fallback"
      : "admission:gray_zone_code_heuristic",
    decidedBy: jevState?.error ? "code_fallback" : "code",
    profile,
    ...(jevState?.error ? { typesafeError: jevState.error } : {}),
  }
}

export function needsTypeSafeGrayZoneJudgment(
  profile: DocumentPageIndexProfile,
  policy?: PageIndexAdmissionPolicy
): boolean {
  const cfg = normalizedPolicy(policy)
  if (!cfg.useTypeSafe || cfg.minChars === 0) return false
  if (profile.charCount < cfg.minChars) return false
  if (!profile.hasEmbeddedBookmarks && profile.tableBlockRatio >= cfg.maxTableRatio) return false
  const clearlyStructuredLong =
    profile.charCount >= cfg.autoChars &&
    (profile.hasEmbeddedBookmarks ||
      profile.distinctSectionCount >= Math.max(3, cfg.minSections) ||
      profile.pageCount >= Math.max(5, cfg.minPages))
  return !clearlyStructuredLong
}

export async function resolvePageIndexAdmission(
  doc: Pick<Document, "title" | "content" | "fileName" | "mimeType" | "tenantId">,
  chunks: readonly Chunk[],
  options: ResolvePageIndexAdmissionOptions = {}
): Promise<PageIndexAdmissionResult> {
  const profile = profileDocumentForPageIndex(doc, chunks, options)
  const policy = options.policy

  if (!needsTypeSafeGrayZoneJudgment(profile, policy)) {
    return evaluatePageIndexAdmission(profile, policy)
  }

  const target =
    options.typesafe !== undefined
      ? options.typesafe
      : resolvePageIndexTypeSafe(options.tenantId ?? doc.tenantId)
  if (!target) {
    return evaluatePageIndexAdmission(profile, policy)
  }

  options.signal?.throwIfAborted()

  const state = {
    title: doc.title,
    file_name: doc.fileName ?? "",
    mime_type: doc.mimeType ?? "",
    char_count: profile.charCount,
    page_count: profile.pageCount,
    child_chunk_count: profile.childChunkCount,
    table_block_ratio: profile.tableBlockRatio,
    headings_sample: profile.headingsSample,
    opening_excerpt: profile.openingExcerpt,
    ...(profile.middleExcerpt ? { middle_excerpt: profile.middleExcerpt } : {}),
  }

  try {
    const rawResponse = await target.client.systemOne(
      {
        model: target.model,
        state,
        questions: PAGEINDEX_ADMISSION_QUESTIONS,
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        timeout: target.timeoutMs ?? DEFAULT_PAGEINDEX_ADMISSION_TIMEOUT_MS,
        retry: { maxRetries: 0 },
      }
    )
    const parsed = admissionResponseSchema.safeParse(rawResponse)
    if (!parsed.success) {
      return evaluatePageIndexAdmission(profile, policy, {
        error: "invalid_typesafe_admission_response",
      })
    }
    return evaluatePageIndexAdmission(profile, policy, {
      verdict: {
        hasNavigableHierarchy: parsed.data.answers.has_navigable_hierarchy.noul,
        benefitsFromSectionLookup: parsed.data.answers.benefits_from_section_lookup.noul,
        ...(parsed.data.model ? { actualModel: parsed.data.model } : {}),
      },
    })
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) throw error
    const message = error instanceof Error ? error.message.slice(0, 160) : "typesafe_request_failed"
    return evaluatePageIndexAdmission(profile, policy, { error: message })
  }
}

export function formatAdmissionMetadata(result: PageIndexAdmissionResult): Record<string, unknown> {
  return {
    decision: result.decision,
    reason: result.reason,
    decidedBy: result.decidedBy,
    charCount: result.profile.charCount,
    estimatedTokens: result.profile.estimatedTokens,
    childChunkCount: result.profile.childChunkCount,
    pageCount: result.profile.pageCount,
    distinctSectionCount: result.profile.distinctSectionCount,
    tableBlockRatio: result.profile.tableBlockRatio,
    hasEmbeddedBookmarks: result.profile.hasEmbeddedBookmarks,
    ...(result.typesafeVerdict ? { typesafeVerdict: result.typesafeVerdict } : {}),
    ...(result.typesafeError ? { typesafeError: result.typesafeError } : {}),
  }
}
