import type { AccessContext } from "../../access/context"
import { getCurrentRunContext, isRunBudgetError } from "../../runtime/run_context"
import type { TracingRuntime } from "../../tracing/contract"
import type { Query, RetrievalResult } from "../../types"
import type { AttachmentSearchOperations, FaqEvidenceOperations, WebEvidenceOperations } from "../../types/retrieval"
import { containsWebUrl } from "../../web/web_evidence"
import type { RetrievalChannel, SearchOptions, SearchOutcome, Searcher } from "../search/interface"
import { hasNoKnowledgeContext, raceAbort, type SearchOperations } from "../search/searcher"
import { chunkKey, type EsSagLexicalStore, type LexicalCandidate } from "./es_lexical"
import { scoreWithJev, type JevCandidate, type JevConfig } from "./jev_scorer"
import { collectExpansionTerms, extractExpansionTerms } from "./text"

interface Candidate {
  key: string
  result: RetrievalResult
  esId?: string
}

interface SagDependencies {
  lexical: Pick<EsSagLexicalStore, "initialRecall" | "documentFrequencies" | "expansionRecall">
  loadParents: SearchOperations["loadParents"]
  resolveJevConfig: (accessContext?: AccessContext) => JevConfig | null
  candidateK: number
  seedK: number
  expansionTermLimit: number
  maxHops: number
  topK: number
  attachments?: AttachmentSearchOperations
  faq?: FaqEvidenceOperations
  web?: WebEvidenceOperations
  tracing?: TracingRuntime
  score?: typeof scoreWithJev
}

export class SagScoringError extends Error {
  constructor() {
    super("SAG evidence scoring failed")
  }
}

function asEvidence({ key, result: { chunk } }: Candidate): JevCandidate {
  const { title, sectionPath } = chunk.metadata
  return {
    key,
    title: typeof title === "string" && title ? title : chunk.documentId,
    heading: Array.isArray(sectionPath) ? sectionPath.join(" > ") : undefined,
    passage: chunk.content,
  }
}

function dedupe(candidates: Candidate[]): Candidate[] {
  return [...new Map(candidates.map((candidate) => [candidate.key, candidate])).values()]
}

export class SagSearcher implements Searcher {
  private readonly cache = new Map<string, Promise<SearchOutcome>>()

  constructor(private readonly deps: SagDependencies) {}

  async search(query: Query, options: SearchOptions = {}): Promise<SearchOutcome> {
    options.signal?.throwIfAborted()
    const { accessContext, retrievalScope, attachments, webRequested, signal } = options
    const webIntent = webRequested === true || containsWebUrl(query.text)
    const key = JSON.stringify([
      webIntent ? query.text : query.text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase(),
      accessContext?.tenantId, accessContext?.subjectId, accessContext?.groups.slice().sort(),
      retrievalScope?.knowledgeBaseIds.slice().sort(), attachments?.sessionId, webRequested === true,
    ])
    const cached = this.cache.get(key)
    if (cached) return raceAbort(cached, signal, "SAG retrieval cancelled")
    const trace = this.deps.tracing?.startOperation("retrieval.search", {
      "retrieval.mode": "sag",
      "retrieval.query_length": query.text.length,
      "langfuse.observation.type": "retriever",
    })
    const run = () => this.searchInternal(query.text, options)
    const pending = (trace ? trace.runInContext(run) : run()).then((outcome) => {
      trace?.end({ outcome: "ok", attributes: {
        "retrieval.status": outcome.status, "retrieval.result_count": outcome.results.length,
        "retrieval.sag_hops": outcome.sagHops,
      } })
      return outcome
    }, (error: unknown) => {
      this.cache.delete(key)
      trace?.end({ outcome: "error", message: "SAG retrieval ended without an outcome" })
      throw error
    })
    this.cache.set(key, pending)
    return pending
  }

  private async searchInternal(text: string, options: SearchOptions): Promise<SearchOutcome> {
    const { accessContext, retrievalScope, signal } = options
    const { lexical, loadParents, attachments, faq, web, candidateK, seedK, maxHops, topK } = this.deps
    const noKnowledge = hasNoKnowledgeContext(retrievalScope)
    const scope = { accessContext, retrievalScope, signal }
    const sessionId = options.attachments?.sessionId
    const requested = options.webRequested === true
    let webDetail: string | undefined
    let lexicalHits: LexicalCandidate[] = []
    const channels: Array<{ channel: RetrievalChannel; run: () => Promise<RetrievalResult[]> }> = []
    if (!noKnowledge) channels.push({ channel: "bm25", run: async () => {
      lexicalHits = await lexical.initialRecall(text, candidateK, scope)
      return []
    } })
    if (attachments && sessionId && accessContext) channels.push({ channel: "attachment", run: () => attachments.search({
      sessionId, tenantId: accessContext.tenantId, subjectId: accessContext.subjectId, query: text, limit: 5,
    }) })
    if (faq && accessContext && retrievalScope && !noKnowledge) channels.push({ channel: "faq", run: () => faq.search({
      tenantId: accessContext.tenantId, knowledgeBaseIds: [...retrievalScope.knowledgeBaseIds], query: text, limit: 3,
    }) })
    if (web && (requested || containsWebUrl(text))) channels.push({ channel: "web", run: async () => {
      const outcome = await web.search({ message: text, query: text, requested, signal })
      if (outcome.status === "unconfigured") webDetail = outcome.detail ?? "web search is not configured"
      return outcome.results.slice(0, 4)
    } })
    if (channels.length === 0) return { status: "insufficient", results: [], unavailableChannels: [], degradationReasons: ["no_knowledge_scope"], sagHops: 0 }

    const settled = await raceAbort(Promise.allSettled(channels.map(async ({ run }) => run())), signal, "SAG recall cancelled")
    signal?.throwIfAborted()
    const unavailableChannels: RetrievalChannel[] = []
    const auxiliary = settled.flatMap((response, index): Candidate[] => {
      if (response.status === "rejected") {
        unavailableChannels.push(channels[index].channel)
        return []
      }
      return response.value.filter(({ chunk }) => chunk.metadata.kind !== "parent")
        .map((result) => ({ key: chunkKey(result.chunk), result }))
    })
    const reasons = webDetail === undefined ? [] : ["web_unconfigured"]
    let pool = dedupe([...lexicalHits, ...auxiliary])
    if (!pool.length && noKnowledge) reasons.push("no_knowledge_scope")
    if (!pool.length) return {
      status: "insufficient", results: [], unavailableChannels, sagHops: 0,
      ...(webDetail !== undefined ? { webDetail } : {}),
      ...(reasons.length ? { degradationReasons: reasons } : {}),
    }
    const jev = this.deps.resolveJevConfig(accessContext)
    if (!jev) throw new SagScoringError()
    const score = this.deps.score ?? scoreWithJev
    const ctx = getCurrentRunContext()
    const protectedHits = lexicalHits.slice(0, 5)
    const carried = new Map<string, Candidate>()
    const latest = new Map<string, Candidate>()
    const seen = new Set<string>()
    const seenEsIds = new Set<string>()
    const expanded = new Set<string>()
    let retained: Candidate[] = []
    let frontier: Candidate[] = []
    let evidence: JevCandidate[] = []
    let sagHops = 0

    for (let hop = 0; hop <= maxHops; hop++) {
      signal?.throwIfAborted()
      if (hop > 0) {
        if (noKnowledge || unavailableChannels.includes("bm25") || !frontier.length) break
        try {
          const seeds = frontier
            .filter(({ result }) => result.source === "bm25" || result.source === "attachment")
            .map(({ result }) => ({ content: result.chunk.content, score: result.score }))
          if (!seeds.length) break
          const expansion = collectExpansionTerms(text, seeds)
          if (!expansion.lookup.length) break
          const { totalChunks, frequencies } = await lexical.documentFrequencies(expansion.lookup, scope)
          const terms = extractExpansionTerms(text, seeds, totalChunks, frequencies, this.deps.expansionTermLimit, expansion)
          if (!terms.length) break
          const incoming = (await lexical.expansionRecall(text, terms, [...seenEsIds], candidateK, scope))
            .filter(({ key }) => !seen.has(key))
          if (!incoming.length) break
          for (const candidate of frontier) carried.set(candidate.key, candidate)
          pool = dedupe([...protectedHits, ...carried.values(), ...incoming])
          evidence = dedupe([...carried.values(), ...incoming.slice(0, seedK)]).map(asEvidence)
          if (hop === 2) {
            const previous = [...latest.values()].sort((a, b) => b.result.score - a.result.score || a.key.localeCompare(b.key))
            const fresh = incoming.slice(0, 20)
            const history = dedupe([...pool.filter(({ key }) => latest.has(key)), ...previous])
            pool = [...history.slice(0, pool.length - fresh.length), ...fresh]
            evidence = retained.slice(0, 10).map((candidate) => ({ ...asEvidence(candidate), previousScore: candidate.result.score }))
          }
        } catch (error) {
          signal?.throwIfAborted()
          if (error instanceof Error && error.name === "AbortError") throw error
          unavailableChannels.push("bm25")
          break
        }
      }
      signal?.throwIfAborted()
      let scores: Map<string, number>
      try {
        scores = await score(jev, text, pool.map(asEvidence), evidence, { signal, ctx, tracing: this.deps.tracing, hop })
      } catch (error) {
        signal?.throwIfAborted()
        if (isRunBudgetError(error) || (error instanceof Error && error.name === "AbortError")) throw error
        throw new SagScoringError()
      }
      signal?.throwIfAborted()
      retained = pool.flatMap((candidate) => {
        const jevScore = scores.get(candidate.key)
        return jevScore === undefined ? [] : [{ ...candidate, result: { ...candidate.result, score: jevScore } }]
      }).sort((a, b) => b.result.score - a.result.score)
      for (const candidate of pool) {
        seen.add(candidate.key)
        if (candidate.esId) seenEsIds.add(candidate.esId)
      }
      for (const candidate of retained) latest.set(candidate.key, candidate)
      frontier = retained.filter(({ key }) => !expanded.has(key)).slice(0, seedK)
      for (const { key } of frontier) expanded.add(key)
      sagHops = hop + 1
    }
    const results = retained.slice(0, topK).map(({ result }) => result)
    const identities = new Map(results.flatMap(({ chunk, source }) => source === "bm25" && chunk.parentId
      ? [[chunkKey({ documentId: chunk.documentId, id: chunk.parentId }), { documentId: chunk.documentId, id: chunk.parentId }]]
      : []))
    signal?.throwIfAborted()
    if (identities.size > 0) {
      try {
        const parents = await raceAbort(loadParents([...identities.values()], accessContext, retrievalScope, signal), signal, "SAG parent expansion cancelled")
        const byKey = new Map(parents.map((parent) => [chunkKey(parent), parent]))
        if ([...identities.keys()].some((key) => !byKey.has(key))) reasons.push("parent_expansion_unavailable")
        for (const result of results) {
          if (result.source === "bm25" && result.chunk.parentId) {
            result.parentChunk = byKey.get(chunkKey({ documentId: result.chunk.documentId, id: result.chunk.parentId }))
          }
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof Error && error.name === "AbortError") throw error
        reasons.push("parent_expansion_unavailable")
      }
    }
    signal?.throwIfAborted()
    return {
      status: !results.length ? "insufficient" : unavailableChannels.length || reasons.length ? "degraded" : "ok",
      results, unavailableChannels, sagHops,
      ...(results.length ? { ordering: { source: "sag_jev" } } : {}),
      ...(reasons.length ? { degradationReasons: reasons } : {}),
      ...(webDetail === undefined ? {} : { webDetail }),
    }
  }
}
