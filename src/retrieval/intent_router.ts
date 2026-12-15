import { noul } from "@typesafe-ai/sdk"
import type { RetrievalIntentSignals } from "../types"
import { hasHierarchicalNavigationIntent, type RetrievalToolName } from "./tool_selector"

export type RetrievalIntentTarget = "rag" | "pageindex" | "graph_delegate"

export interface RetrievalIntentPolicy {
  mode?: "intent" | "llm"
  pageIndexKeywords?: readonly string[]
  ragKeywords?: readonly string[]
  graphKeywords?: readonly string[]
  pageIndexPatterns?: readonly RegExp[]
  ragPatterns?: readonly RegExp[]
  navigationThreshold?: number
  relationThreshold?: number
}

export interface RetrievalIntentContext {
  hasEligiblePageIndexTrees?: boolean
  jevSignals?: RetrievalIntentSignals
}

export interface RetrievalIntentDecision {
  target: RetrievalIntentTarget
  tool?: RetrievalToolName
  reason: string
  bypassApplicabilityGate: boolean
  matchedRule?: string
}

export const DEFAULT_INTENT_NAVIGATION_THRESHOLD = 0.7
export const DEFAULT_INTENT_RELATION_THRESHOLD = 0.7
const UNCERTAIN_LOWER_BOUND = 0.3

const CN_NUMERAL_PAGE_RE = /第\s*[零一二两三四五六七八九十百]+\s*页/
const EXPLICIT_SECTION_NUM_RE = /(?:^|[\s(（【[])\d+\.\d+(?:\.\d+)?(?=$|[\s,，。.)）】\]])/
const GRAPH_RELATION_RE =
  /关系|关联|上下游|依赖|图谱|谁负责|汇报关系|所属|链路|路径|\b(?:relationship|connected\s+to|depends\s+on|reports\s+to|upstream|downstream)\b/i

export const RETRIEVAL_INTENT_QUESTIONS = {
  wants_document_navigation: noul(
    "Is the user asking to locate a specific page, chapter, section, outline, or full section-level summary inside a document?",
    {
      true: "The query points to a page, chapter, section, appendix, table of contents, or asks for the overall content or complete rules of a specific section/clause part of a document.",
      false: "The query asks for a specific factual value, definition, error code, short policy number, or general procedure step; merely mentioning '这份文档', '文件', or '第一步' while asking a short factual/procedural question is false.",
    }
  ),
  wants_entity_relations: noul(
    "Is the user asking about relationships, dependencies, ownership, reporting lines, or connections between multiple named entities or systems?",
    {
      true: "The query asks which upstream/downstream systems, owners, teams, or entities are connected to, depend on, or report to another entity.",
      false: "The query asks about a single policy, error code, procedure, or document section without traversing relationships between entities.",
    }
  ),
}

export function parseKeywordListEnv(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，;；\r\n]+/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function matchKeyword(textLower: string, keywords?: readonly string[]): string | undefined {
  if (!keywords || keywords.length === 0) return undefined
  for (const keyword of keywords) {
    const trimmed = keyword.trim()
    if (!trimmed) continue
    if (textLower.includes(trimmed.toLowerCase())) return trimmed
  }
  return undefined
}

function matchPattern(text: string, patterns?: readonly RegExp[]): string | undefined {
  if (!patterns || patterns.length === 0) return undefined
  for (const pattern of patterns) {
    if (pattern.test(text)) return pattern.source
  }
  return undefined
}

function hasExplicitHierarchicalIntent(queryText: string): boolean {
  return (
    hasHierarchicalNavigationIntent(queryText) ||
    CN_NUMERAL_PAGE_RE.test(queryText) ||
    EXPLICIT_SECTION_NUM_RE.test(queryText)
  )
}

export function classifyRetrievalIntent(
  queryText: string,
  policy?: RetrievalIntentPolicy,
  context?: RetrievalIntentContext
): RetrievalIntentDecision {
  const trimmed = queryText.trim()
  const lower = trimmed.toLowerCase()
  const hasTrees = context?.hasEligiblePageIndexTrees !== false

  const ragKeyword = matchKeyword(lower, policy?.ragKeywords)
  if (ragKeyword) {
    return {
      target: "rag",
      tool: "semantic_lexical_hybrid",
      reason: "intent:custom_rag",
      bypassApplicabilityGate: false,
      matchedRule: ragKeyword,
    }
  }

  const ragPattern = matchPattern(trimmed, policy?.ragPatterns)
  if (ragPattern) {
    return {
      target: "rag",
      tool: "semantic_lexical_hybrid",
      reason: "intent:custom_rag",
      bypassApplicabilityGate: false,
      matchedRule: ragPattern,
    }
  }

  const pageIndexKeyword = matchKeyword(lower, policy?.pageIndexKeywords)
  const pageIndexPattern = pageIndexKeyword
    ? undefined
    : matchPattern(trimmed, policy?.pageIndexPatterns)
  const customPageIndexRule = pageIndexKeyword ?? pageIndexPattern
  if (customPageIndexRule) {
    if (!hasTrees) {
      return {
        target: "rag",
        tool: "semantic_lexical_hybrid",
        reason: "intent:no_pageindex_trees",
        bypassApplicabilityGate: false,
        matchedRule: customPageIndexRule,
      }
    }
    return {
      target: "pageindex",
      tool: "pageindex_hierarchy",
      reason: "intent:custom_pageindex",
      bypassApplicabilityGate: true,
      matchedRule: customPageIndexRule,
    }
  }

  const graphKeyword = matchKeyword(lower, policy?.graphKeywords)
  if (graphKeyword) {
    return {
      target: "graph_delegate",
      reason: "intent:custom_graph",
      bypassApplicabilityGate: false,
      matchedRule: graphKeyword,
    }
  }

  if (hasExplicitHierarchicalIntent(trimmed)) {
    if (!hasTrees) {
      return {
        target: "rag",
        tool: "semantic_lexical_hybrid",
        reason: "intent:no_pageindex_trees",
        bypassApplicabilityGate: false,
      }
    }
    return {
      target: "pageindex",
      tool: "pageindex_hierarchy",
      reason: "intent:hierarchical_navigation",
      bypassApplicabilityGate: true,
    }
  }

  if (GRAPH_RELATION_RE.test(trimmed)) {
    return {
      target: "graph_delegate",
      reason: "intent:graph_relation",
      bypassApplicabilityGate: false,
    }
  }

  const signals = context?.jevSignals
  if (signals) {
    const navThreshold = policy?.navigationThreshold ?? DEFAULT_INTENT_NAVIGATION_THRESHOLD
    const relThreshold = policy?.relationThreshold ?? DEFAULT_INTENT_RELATION_THRESHOLD

    if (signals.wantsDocumentNavigation >= navThreshold) {
      if (!hasTrees) {
        return {
          target: "rag",
          tool: "semantic_lexical_hybrid",
          reason: "intent:no_pageindex_trees",
          bypassApplicabilityGate: false,
        }
      }
      return {
        target: "pageindex",
        tool: "pageindex_hierarchy",
        reason: "intent:typesafe_navigation",
        bypassApplicabilityGate: true,
      }
    }

    if (signals.wantsEntityRelations >= relThreshold) {
      return {
        target: "graph_delegate",
        reason: "intent:typesafe_graph",
        bypassApplicabilityGate: false,
      }
    }

    if (
      signals.wantsDocumentNavigation > UNCERTAIN_LOWER_BOUND ||
      signals.wantsEntityRelations > UNCERTAIN_LOWER_BOUND
    ) {
      return {
        target: "rag",
        tool: "semantic_lexical_hybrid",
        reason: "intent:typesafe_uncertain_rag_default",
        bypassApplicabilityGate: false,
      }
    }
  }

  return {
    target: "rag",
    tool: "semantic_lexical_hybrid",
    reason: "intent:rag_default",
    bypassApplicabilityGate: false,
  }
}
