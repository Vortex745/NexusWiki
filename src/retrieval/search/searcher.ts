import { resolveChunkIndexName } from "../../config"
import type { TracingRuntime } from "../../tracing/contract"
import type { Client } from "@elastic/elasticsearch"
import type OpenAI from "openai"
import type { Driver } from "neo4j-driver"
import { int as neo4jInt } from "neo4j-driver"
import { createDriver } from "../../graph"
import type {
  PageIndexNodeEligibility,
  PageIndexRepository,
} from "../../ingestion/tracking/page_index_repo"
import type { ActiveVersionRepository } from "../../ingestion/tracking/active_version_repo"
import type { AccessContext } from "../../access/context"
import type { Query, RetrievalResult, Chunk } from "../../types"
import type { RetrievalScope } from "../../types/retrieval_scope"
import type {
  AttachmentSearchOperations,
  FaqEvidenceOperations,
  WebEvidenceOperations,
} from "../../types/retrieval"
import { containsWebUrl } from "../../web/web_evidence"
import type {
  DebugCandidate,
  Reranker,
  RetrievalChannel,
  RetrievalDebugTrace,
  RetrievalOrdering,
  SearchOptions,
  SearchOutcome,
  Searcher,
} from "./interface"
import {
  ALL_RETRIEVAL_CHANNELS,
  RerankerNotConfiguredError,
  validateChannelSelection,
} from "./interface"
import { chunkTextQuery } from "./lexical_query"
import { rrf } from "./rrf"
import { navigatePageIndex } from "../page_index"

const CHANNEL_TOP_K = 5
const RESULT_TOP_K = 10

/**
 * Ticket UT-04: documentId value that can never match a real document, used
 * when the active-version filter is wired but ZERO documents are active. The
 * previous behavior dropped the filter entirely on an empty active set, which
 * let the first unverified (never-activated) candidates leak into retrieval —
 * exactly the leak this fail-closed filter closes.
 */
export const NO_ACTIVE_DOCUMENT_SENTINEL = "__no_active_document__"

/**
 * UT-04: the active-version terms filter is fail-closed — an empty active set
 * hides everything instead of disabling the filter. Pure helper so the
 * contract is unit-testable without Elasticsearch.
 */
export function activeTermsFilterFor(activeDocIds: readonly string[]): Array<Record<string, unknown>> {
  return [{
    terms: {
      documentId: activeDocIds.length > 0
        ? [...activeDocIds]
        : [NO_ACTIVE_DOCUMENT_SENTINEL],
    },
  }]
}

/**
 * Eval refactor Ticket 03 — explicit small-candidate policy: a single
 * candidate has no ordering to decide, so the fused order is published with
 * an honest `below_threshold` label. Two or more candidates are always sent
 * to the configured dedicated reranker (there is no Chat-scoring path).
 */
const RERANK_MIN_CANDIDATES = 2
const GRAPH_CANDIDATE_MULTIPLIER = 4
const GRAPH_HOPS = 1
/**
 * PT-10 (audit finding F1): the ceiling itself is unchanged — five nodes per
 * PageIndex lookup. What changed is WHO may occupy those five slots: the
 * eligibility axes below are resolved by the repository's own query before
 * `ORDER BY document_id, node_id LIMIT 5`, so material from another tenant,
 * another knowledge base, an invisible group or a non-active version can no
 * longer push an eligible target out of the run. Raising this number would not
 * fix that — it would only read more ineligible material.
 */
const PAGE_INDEX_NODE_LIMIT = 5
/**
 * Ticket 31 (FAQ-01B): at most this many FAQ entries join one search as
 * evidence — a standard-answer channel, not a second result set.
 */
const FAQ_EVIDENCE_LIMIT = 3

/**
 * Ticket 36 (WEB-01): the web channel is a bounded CONTEXT source, not a
 * second result set — at most this many web results join one search.
 */
const WEB_EVIDENCE_LIMIT = 4

function abortError(message: string): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

/**
 * Race a promise against an optional AbortSignal so a hung call (e.g. a
 * Neo4j `session.run` that has no native signal support) cannot hold the
 * retrieval stage open past the run deadline. The underlying promise is
 * NOT cancelled — callers must still release resources (session.close in
 * a finally block) — but the awaiting stage rejects promptly, converging
 * cancellation to the single AbortError terminal.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(message))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(message))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

export function childFilter() {
  return {
    bool: {
      minimum_should_match: 1,
      should: [
        { term: { kind: "child" } },
        { term: { kind: "image" } },
        { bool: { must_not: [{ exists: { field: "kind" } }] } },
      ],
    },
  }
}

/**
 * Ticket 07 P2: Build the Elasticsearch filter clauses that enforce Access
 * Context on a chunk index. Returns an empty array when no AccessContext is
 * supplied (legacy/single-tenant callers) so existing behavior is unchanged.
 *
 * Semantics (spec §6):
 * - tenantId is a hard filter — chunks from other tenants are never visible.
 * - allowedGroups=[] on the caller means "tenant-wide user" (e.g. the
 *   single-tenant default): no group filter is added, so the caller sees
 *   every same-tenant chunk.
 * - allowedGroups non-empty on the caller means "group-restricted user":
 *   a chunk is visible when its own allowedGroups is empty (tenant-wide
 *   chunk) OR intersects the caller's groups. ES `exists` returns false
 *   for an empty-array keyword field, so `must_not: exists` matches
 *   tenant-wide chunks reliably.
 */
export function accessContextFilter(ac?: AccessContext): Array<Record<string, unknown>> {
  if (!ac) return []
  const filters: Array<Record<string, unknown>> = [
    { term: { tenantId: ac.tenantId } },
  ]
  if (ac.groups.length > 0) {
    filters.push({
      bool: {
        minimum_should_match: 1,
        should: [
          { bool: { must_not: [{ exists: { field: "allowedGroups" } }] } },
          { terms: { allowedGroups: ac.groups } },
        ],
      },
    })
  }
  return filters
}

/**
 * Ticket 05 (KB-03A): the knowledge-base dimension of a chunk filter.
 *
 * - No scope → no clause. A caller that carries no knowledge scope (legacy
 *   release probes, isolated evaluation runs) keeps its previous behavior.
 * - Scope with ids → one `terms` clause on the `knowledgeBaseId` keyword that
 *   ingestion stamps on every chunk (spec §8.1 L239).
 * - Scope with zero ids → also no clause HERE, because
 *   {@link hasNoKnowledgeContext} already made the channel return no evidence
 *   before any query was built. An empty scope must never degrade into an
 *   unfiltered read.
 */
export function knowledgeBaseFilter(scope?: RetrievalScope): Array<Record<string, unknown>> {
  if (!scope || scope.knowledgeBaseIds.length === 0) return []
  return [{ terms: { knowledgeBaseId: [...scope.knowledgeBaseIds] } }]
}

/**
 * Ticket 05 (KB-03A, spec §8.1 L242): an explicit empty scope is "no knowledge
 * context" — a legal answer that means "search nothing", never "search
 * everything". Channels that enforce scope return zero evidence immediately,
 * before any embedding or search call is issued.
 */
export function hasNoKnowledgeContext(scope?: RetrievalScope): boolean {
  return scope !== undefined && scope.knowledgeBaseIds.length === 0
}

/**
 * Ticket 06 (KB-03B): the knowledge-base dimension of an application-layer
 * filter over KB-tagged records — graph relation provenance and PageIndex
 * nodes. Graph entities are shared across knowledge bases, so the relation
 * records beneath them are what carries ownership; each one must be
 * authorized on its own or a shared entity would leak another knowledge
 * base's relations and supporting documents.
 *
 * - No scope → no filtering. A caller that carries no knowledge scope
 *   (legacy release probes, isolated evaluation runs) keeps its previous
 *   behavior.
 * - Scope present → a record survives only when it is tagged with a
 *   knowledgeBaseId inside the scope. An untagged record cannot be
 *   authorized, so it is dropped (fail-closed) — mirroring the ES `terms`
 *   clause, which can never match a document whose knowledgeBaseId field is
 *   missing.
 */
export function filterByKnowledgeBase<T extends { knowledgeBaseId?: string }>(
  items: T[],
  scope?: RetrievalScope
): T[] {
  if (!scope) return items
  const allowed = new Set(scope.knowledgeBaseIds)
  return items.filter((item) =>
    item.knowledgeBaseId !== undefined && allowed.has(item.knowledgeBaseId)
  )
}

/**
 * Ticket 07 P3: Filter PageIndex nodes (or any node-shaped object) by Access
 * Context in the application layer, before linked Chunk IDs are extracted.
 * This enforces spec §6 "PageIndex lookup filters before linked Chunk IDs
 * are returned" without modifying the PageIndexRepository surface.
 *
 * Semantics mirror accessContextFilter:
 * - No AccessContext → no filtering (legacy/single-tenant callers).
 * - tenantId must match exactly.
 * - Caller groups empty (tenant-wide user) → all same-tenant nodes visible.
 * - Caller groups non-empty → node visible when its own allowedGroups is
 *   empty (tenant-wide node) OR intersects the caller's groups.
 */
function filterNodesByAccessContext<N extends { tenantId?: string; allowedGroups?: string[] }>(
  nodes: N[],
  ac?: AccessContext
): N[] {
  if (!ac) return nodes
  return nodes.filter((node) => {
    if (node.tenantId !== ac.tenantId) return false
    if (ac.groups.length === 0) return true
    const nodeGroups = node.allowedGroups ?? []
    if (nodeGroups.length === 0) return true
    return nodeGroups.some((g) => ac.groups.includes(g))
  })
}

/**
 * Ticket 07 P4: Filter graph provenance records by Access Context before
 * building the chunk-identity set used for ES recheck. Enforces spec §6:
 * "a result becomes Evidence only after its provenance resolves to an active
 * authorized Chunk."
 *
 * Semantics:
 * - No AccessContext → no filtering (legacy/single-tenant callers).
 * - Legacy 2-element provenance (no tenantId) passes through unchanged —
 *   the ES recheck is the authoritative gate for those records, since we
 *   cannot authorize them at the app layer without a tenant tag.
 * - 4-element provenance (with tenantId) is authorized at the app layer:
 *   tenantId must match exactly, and group semantics mirror
 *   filterNodesByAccessContext (empty caller groups = tenant-wide;
 *   empty provenance groups = tenant-wide chunk; otherwise intersect).
 */
export function filterProvenanceByAccessContext<P extends { tenantId?: string; allowedGroups?: string[] }>(
  provenance: P[],
  ac?: AccessContext
): P[] {
  if (!ac) return provenance
  return provenance.filter((p) => {
    if (p.tenantId === undefined) return true
    if (p.tenantId !== ac.tenantId) return false
    if (ac.groups.length === 0) return true
    const pGroups = p.allowedGroups ?? []
    if (pGroups.length === 0) return true
    return pGroups.some((g) => ac.groups.includes(g))
  })
}

export interface SearchOperations {
  readonly chunkIndexName?: string
  vectorSearch(query: Query, topK: number, hypothesis?: string, accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]>
  bm25Search(query: Query, topK: number, accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]>
  graphSearch(query: Query, topK: number, seeds?: string[], accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]>
  pageIndexSearch(
    query: Query,
    topK: number,
    accessContext?: AccessContext,
    retrievalScope?: RetrievalScope,
    signal?: AbortSignal,
    options?: { allowLlm?: boolean }
  ): Promise<RetrievalResult[]>
  rerank(query: string, results: RetrievalResult[], signal?: AbortSignal): Promise<RetrievalResult[]>
  loadParents(identities: Array<{ documentId: string; id: string }>, accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<Chunk[]>
}

export interface RuntimeSearchDependencies {
  es: Client
  /**
   * @deprecated Eval refactor Ticket 03: the Chat-per-fragment rerank was the
   * only consumer of this client and has been removed. Accepted (and ignored)
   * so existing construction sites keep compiling; do not add new readers.
   */
  chatClient?: OpenAI
  embeddingClient: OpenAI
  /**
   * @deprecated See {@link RuntimeSearchDependencies.chatClient}.
   */
  chatModel?: string
  embeddingModel: string
  graphDriver?: Driver
  pageIndexRepo?: PageIndexRepository
  activeVersionRepo?: ActiveVersionRepository
  /** Eval refactor Ticket 02: chunk index searched. Omitted → the business
   * index (legacy default). */
  indexName?: string
  /** Eval refactor Ticket 03: dedicated reranker. Omitted → retrieval
   * publishes the fused order and reports `rerank reason: not_configured`
   * (degraded status) instead of falling back to any other scorer. */
  reranker?: Reranker
  /** Optional tenant-scoped, budget-tracked chat client for Tier-2 PageIndex tree navigation. */
  pageIndexChatClient?: OpenAI
  pageIndexChatModel?: string
  pageIndexLlmTimeoutMs?: number
}

export class RuntimeSearchOperations implements SearchOperations {
  constructor(private dependencies: RuntimeSearchDependencies) {}

  private get indexName(): string {
    return resolveChunkIndexName(this.dependencies.indexName)
  }

  get chunkIndexName(): string {
    return this.indexName
  }

  private activeTermsFilter(): Array<Record<string, unknown>> {
    const repo = this.dependencies.activeVersionRepo
    if (!repo) return []
    return activeTermsFilterFor(repo.getActiveDocIds())
  }

  /**
   * PT-10 (audit finding F1): the eligibility axes the bounded PageIndex node
   * selection resolves inside its own SQL, before the ceiling is applied.
   *
   * The rules are NOT new — each axis is the one already enforced afterwards by
   * `filterNodesByAccessContext` / `filterByKnowledgeBase` and by the hydration
   * filters (`accessContextFilter`, `knowledgeBaseFilter`,
   * `activeTermsFilterFor`), so the pre-selection decision and the re-check can
   * never disagree.
   *
   * Axes are only ever ADDED from what the caller actually carries, which keeps
   * the three existing behaviors distinguishable:
   *  - no AccessContext → no tenant/group axis (legacy single-tenant callers);
   *    an AccessContext is always tenant-bound, so an `admin` scope gains
   *    neither cross-tenant nor cross-knowledge-base reach;
   *  - no RetrievalScope → no knowledge axis (a legacy read spans bases), while
   *    an explicit EMPTY scope never reaches the repository at all —
   *    `hasNoKnowledgeContext` short-circuits the channel first;
   *  - no active-version repository → no active axis (an evaluation scope owns a
   *    dedicated ephemeral index and must keep reading its whole corpus);
   *    a wired repository → active versions only, so a configured-but-empty
   *    active set legitimately selects nothing instead of collapsing into the
   *    unconfigured default.
   *
   * Returns `undefined` when nothing is known, so a legacy caller emits exactly
   * the pre-existing two-argument read.
   */
  private pageIndexEligibility(
    accessContext?: AccessContext,
    retrievalScope?: RetrievalScope
  ): PageIndexNodeEligibility | undefined {
    const eligibility: PageIndexNodeEligibility = {}
    if (accessContext) {
      eligibility.tenantId = accessContext.tenantId
      eligibility.callerGroups = accessContext.groups
    }
    if (retrievalScope) {
      eligibility.knowledgeBaseIds = retrievalScope.knowledgeBaseIds
    }
    if (this.dependencies.activeVersionRepo) {
      eligibility.restrictToActiveDocumentVersions = true
    }
    return Object.keys(eligibility).length > 0 ? eligibility : undefined
  }

  async vectorSearch(query: Query, topK: number, hypothesis?: string, accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]> {
    // Ticket 05 (KB-03A): an explicit empty scope means "no knowledge
    // context" — answer with no evidence, and do not even spend an embedding
    // call on it.
    if (hasNoKnowledgeContext(retrievalScope)) return []
    const embedInput = hypothesis && hypothesis.trim() ? hypothesis : query.text
    const emb = await this.dependencies.embeddingClient.embeddings.create(
      {
        model: this.dependencies.embeddingModel,
        input: embedInput,
        // Float encoding: the SDK's base64 default can yield truncated
        // vectors on some providers (see store.ts) — the query vector must
        // live in the same 1024-dim space as the indexed chunks.
        encoding_format: "float",
      },
      { signal }
    )
    const filters = [
      childFilter(),
      ...this.activeTermsFilter(),
      ...accessContextFilter(accessContext),
      ...knowledgeBaseFilter(retrievalScope),
    ]
    const res = await this.dependencies.es.search({
      index: this.indexName,
      knn: {
        field: "embedding",
        query_vector: emb.data[0].embedding,
        k: topK,
        num_candidates: topK * 10,
        filter: filters.length > 1
          ? { bool: { must: filters } }
          : filters[0],
      },
      _source: true,
    }, { signal })
    return res.hits.hits.map((hit) => ({
      chunk: hit._source as unknown as Chunk,
      score: hit._score ?? 0,
      source: "vector" as const,
      wikilinks: [],
    }))
  }

  async bm25Search(query: Query, topK: number, accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]> {
    // Ticket 05 (KB-03A): empty scope = no knowledge context, no query.
    if (!query.text.trim() || hasNoKnowledgeContext(retrievalScope)) return []
    const res = await this.dependencies.es.search({
      index: this.indexName,
      query: {
        bool: {
          must: [chunkTextQuery(query.text)],
          filter: [
            childFilter(),
            ...this.activeTermsFilter(),
            ...accessContextFilter(accessContext),
            ...knowledgeBaseFilter(retrievalScope),
          ],
        },
      },
      size: topK,
      _source: true,
      allow_partial_search_results: false,
    }, { signal })
    if (res.timed_out || res._shards?.failed) throw new Error("BM25 search returned incomplete results")
    return res.hits.hits.map((hit) => ({
      chunk: hit._source as unknown as Chunk,
      score: hit._score ?? 0,
      source: "bm25" as const,
      wikilinks: [],
    }))
  }

  async graphSearch(query: Query, topK: number, seeds?: string[], accessContext?: AccessContext, retrievalScope?: RetrievalScope, signal?: AbortSignal): Promise<RetrievalResult[]> {
    // Ticket 06 (KB-03B): an explicit empty scope means "no knowledge
    // context" — no Neo4j session, no ES query, no evidence.
    if (hasNoKnowledgeContext(retrievalScope)) return []
    // createDriver() lazily initializes the singleton (idempotent) so a fresh
    // server process can serve graph queries without a prior ingestion run.
    const driver = this.dependencies.graphDriver ?? createDriver()
    const session = driver.session()
    const candidateLimit = topK * GRAPH_CANDIDATE_MULTIPLIER
    const graphQuery = query.text.normalize("NFKC").trim().toLowerCase().slice(0, 512)
    const queryTerms = [...new Set(graphQuery.match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 16)
    const seedList = Array.isArray(seeds)
      ? seeds.map((s) => String(s)).filter((s) => s.length > 0).slice(0, 16)
      : []
    try {
      const res = await raceAbort(
        session.run(
          `MATCH (e:Entity)
           WHERE toLower($query) CONTAINS toLower(e.name)
              OR any(a IN e.aliases WHERE toLower($query) CONTAINS toLower(a))
              OR any(term IN $queryTerms WHERE
                toLower(e.name) CONTAINS term OR
                any(a IN e.aliases WHERE toLower(a) CONTAINS term)
              )
              OR any(s IN $seeds WHERE toLower(e.name) = toLower(s))
           WITH e
           ORDER BY e.id
           LIMIT $entityLimit
           OPTIONAL MATCH (e)-[r]-(related:Entity)
           WITH e, r, related
           ORDER BY e.id, coalesce(r.fact, ''), related.id
           LIMIT $relationshipLimit
           WITH collect(DISTINCT e.name) + collect(DISTINCT related.name) AS names,
                collect(DISTINCT {
                  values: CASE
                    WHEN r.fact IS NOT NULL THEN [r.fact]
                    ELSE coalesce(r.relations, [])
                  END,
                  weight: coalesce(r.weight, 0.5),
                  provenance: coalesce(r.provenance, [])
                }) AS relationGroups
           RETURN names,
                  relationGroups`,
        {
          query: graphQuery,
          queryTerms,
          seeds: seedList,
          // Neo4j LIMIT parameters must be driver Integers — a plain JS number
          // serializes as Float (e.g. 20.0) and the server rejects it.
          entityLimit: neo4jInt(candidateLimit),
          relationshipLimit: neo4jInt(candidateLimit),
        }
        ),
        signal,
        "Answer run cancelled during graph query"
      )
      const names = [...new Set(
        res.records.flatMap((record) => (record.get("names") ?? []) as string[])
          .map(name => name.trim()).filter(Boolean)
      )]
      const relations = res.records.flatMap((record) =>
        (record.get("relationGroups") as unknown[]).flatMap((group) => {
          if (!group || typeof group !== "object" || Array.isArray(group)) return []
          const values = (group as { values?: unknown }).values
          const rawWeight = (group as { weight?: unknown }).weight
          const rawProvenance = (group as { provenance?: unknown }).provenance
          if (!Array.isArray(values)) return []
          const weight = typeof rawWeight === "number" && Number.isFinite(rawWeight)
            ? Math.max(0, Math.min(1, rawWeight))
            : 0.5
          const provenance = filterByKnowledgeBase(
            filterProvenanceByAccessContext(
              parseGraphProvenance(rawProvenance),
              accessContext
            ),
            retrievalScope
          )
          return values.flatMap((value) => {
            if (typeof value !== "string") return []
            const separator = value.indexOf(":")
            const direction = value.slice(0, separator).split("->")
            if (separator < 0 || direction.length !== 2) return []
            return [{
              sourceEntityId: direction[0],
              targetEntityId: direction[1],
              relation: value.slice(separator + 1),
              weight,
              provenance,
            }]
          })
        })
      )
      const provenance = [...new Map(relations.flatMap(({ provenance = [] }) =>
        provenance.map(({ documentId, chunkId }) => [
          `${documentId}\0${chunkId}`,
          { documentId, id: chunkId },
        ] as const)
      )).values()].slice(0, candidateLimit)
      if (names.length === 0 && provenance.length === 0) return []
      const selected = new Set(provenance.map(({ documentId, id }) =>
        `${documentId}\0${id}`
      ))
      const boundedRelations = relations.flatMap((relation) => {
        const bounded = (relation.provenance ?? []).filter(({ documentId, chunkId }) =>
          selected.has(`${documentId}\0${chunkId}`)
        )
        return bounded.length > 0 ? [{ ...relation, provenance: bounded }] : []
      })

      const esRes = await this.dependencies.es.search({
        index: this.indexName,
        query: provenance.length > 0
          ? {
              bool: {
                minimum_should_match: 1,
          should: provenance.map(({ documentId, id }) => ({
            bool: {
              must: [
                { term: { documentId } },
                { term: { id } },
              ],
            },
          })),
          // Ticket 06 (KB-03B): hydration re-checks the knowledge scope so a
          // candidate is Evidence only after it resolves to a chunk the scope
          // still owns.
          filter: [childFilter(), ...this.activeTermsFilter(), ...accessContextFilter(accessContext), ...knowledgeBaseFilter(retrievalScope)],
              },
            }
          : {
              bool: {
                should: names.map(chunkTextQuery),
                minimum_should_match: 1,
                // P2.2: fallback path mirrors primary path ACL + active-version
                // filters (closes GRAPH_RETRIEVAL_FALLBACK_BYPASS).
                // Ticket 06 (KB-03B): fallback hydration carries the knowledge
                // scope too.
                filter: [childFilter(), ...this.activeTermsFilter(), ...accessContextFilter(accessContext), ...knowledgeBaseFilter(retrievalScope)],
              },
            },
        size: topK,
        _source: true,
        allow_partial_search_results: false,
      }, { signal })
      if (esRes.timed_out || esRes._shards?.failed) throw new Error("Graph search returned incomplete results")
      return esRes.hits.hits.map((hit) => {
        const chunk = hit._source as unknown as Chunk
        const identity = `${chunk.documentId}\0${chunk.id}`
        const wikilinks = boundedRelations.filter(({ provenance = [] }) =>
          provenance.some(({ documentId, chunkId }) =>
            `${documentId}\0${chunkId}` === identity
          )
        )
        const graphPath = wikilinks.flatMap(({ sourceEntityId, relation, targetEntityId }) =>
          [sourceEntityId, relation, targetEntityId]
        ).slice(0, 32)
        return {
          chunk: {
            ...chunk,
            metadata: {
              ...chunk.metadata,
              ...(graphPath.length > 0 ? { graphPath } : {}),
            },
          },
          score: hit._score ?? 0,
          source: "graph" as const,
          wikilinks,
        }
      })
    } finally {
      await session.close()
    }
  }

  async pageIndexSearch(
    query: Query,
    topK: number,
    accessContext?: AccessContext,
    retrievalScope?: RetrievalScope,
    signal?: AbortSignal,
    options?: { allowLlm?: boolean }
  ): Promise<RetrievalResult[]> {
    // Ticket 06 (KB-03B): an explicit empty scope means "no knowledge
    // context" — no node lookup, no ES query.
    if (hasNoKnowledgeContext(retrievalScope)) return []
    const repo = this.dependencies.pageIndexRepo
    if (!repo) throw new Error("pageIndex repository unavailable")
    const eligibility = this.pageIndexEligibility(accessContext, retrievalScope)
    const navigation = await navigatePageIndex(repo, query.text, {
      limit: PAGE_INDEX_NODE_LIMIT,
      eligibility,
      ...(options?.allowLlm !== undefined ? { allowLlm: options.allowLlm } : {}),
      ...(this.dependencies.pageIndexLlmTimeoutMs !== undefined
        ? { llmTimeoutMs: this.dependencies.pageIndexLlmTimeoutMs }
        : {}),
      ...(this.dependencies.pageIndexChatClient && this.dependencies.pageIndexChatModel
        ? {
            chatClient: this.dependencies.pageIndexChatClient,
            chatModel: this.dependencies.pageIndexChatModel,
          }
        : {}),
      signal,
    })
    // Defense in depth, deliberately kept: the application-layer filters still
    // run, so a repository that ignored the eligibility argument — or a row that
    // lost eligibility between the query and this line — cannot reach hydration.
    const nodes = filterByKnowledgeBase(
      filterNodesByAccessContext(navigation.nodes, accessContext),
      retrievalScope
    )
    const authorizedDocIds = new Set(nodes.map((node) => node.documentId))
    const pageRanges = navigation.pageRanges.filter(
      (range) => authorizedDocIds.size === 0 || authorizedDocIds.has(range.documentId)
    )
    if (nodes.length === 0 && pageRanges.length === 0) return []

    const seen = new Set<string>()
    const rankByKey = new Map<string, number>()
    const unique: Array<{ documentId: string; chunkId: string }> = []
    for (const node of nodes) {
      for (const chunkId of node.linkedChunkIds) {
        const key = `${node.documentId}\0${chunkId}`
        if (seen.has(key)) continue
        seen.add(key)
        rankByKey.set(key, unique.length)
        unique.push({ documentId: node.documentId, chunkId })
        if (unique.length >= topK) break
      }
      if (unique.length >= topK) break
    }

    const baseFilters = [
      childFilter(),
      ...this.activeTermsFilter(),
      ...accessContextFilter(accessContext),
      // Ticket 06 (KB-03B): chunk hydration re-checks the knowledge scope.
      ...knowledgeBaseFilter(retrievalScope),
    ]

    const results: RetrievalResult[] = []
    const hydratedKeys = new Set<string>()

    if (unique.length > 0) {
      const esRes = await this.dependencies.es.search({
        index: this.indexName,
        query: {
          bool: {
            minimum_should_match: 1,
            should: unique.map(({ documentId, chunkId }) => ({
              bool: {
                must: [
                  { term: { documentId } },
                  { term: { id: chunkId } },
                ],
              },
            })),
            filter: baseFilters,
          },
        },
        size: topK,
        _source: true,
      }, { signal })

      const mapped = esRes.hits.hits.map((hit) => {
        const chunk = hit._source as unknown as Chunk
        const key = `${chunk.documentId}\0${chunk.id}`
        hydratedKeys.add(key)
        return {
          chunk,
          score: hit._score ?? 0,
          source: "pageIndex" as const,
          wikilinks: [],
          _rank: rankByKey.get(key) ?? Number.MAX_SAFE_INTEGER,
        }
      })
      mapped.sort((a, b) => a._rank - b._rank)
      for (const { _rank: _, ...item } of mapped) {
        results.push(item)
      }
    }

    // Fallback ES page-range hydration for bookmark-synthesized nodes, scanned
    // page nodes, or explicit LLM page selections that carry no linkedChunkIds.
    const unlinkedRanges: Array<{ documentId: string; pageStart: number; pageEnd: number }> = []
    const seenRange = new Set<string>()
    for (const node of nodes) {
      if (node.linkedChunkIds.length === 0 && node.pageStart !== null && node.pageEnd !== null) {
        const key = `${node.documentId}:${node.pageStart}-${node.pageEnd}`
        if (!seenRange.has(key)) {
          seenRange.add(key)
          unlinkedRanges.push({
            documentId: node.documentId,
            pageStart: node.pageStart,
            pageEnd: node.pageEnd,
          })
        }
      }
    }
    if (results.length < topK) {
      for (const range of pageRanges) {
        const key = `${range.documentId}:${range.pageStart}-${range.pageEnd}`
        if (!seenRange.has(key)) {
          seenRange.add(key)
          unlinkedRanges.push(range)
        }
      }
    }

    if (unlinkedRanges.length > 0 && results.length < topK) {
      const remaining = topK - results.length
      const pageRes = await this.dependencies.es.search({
        index: this.indexName,
        query: {
          bool: {
            minimum_should_match: 1,
            should: unlinkedRanges.map(({ documentId, pageStart, pageEnd }) => ({
              bool: {
                must: [
                  { term: { documentId } },
                  {
                    bool: {
                      minimum_should_match: 1,
                      should: [
                        { range: { "metadata.page": { gte: pageStart, lte: pageEnd } } },
                        {
                          range: {
                            "metadata.normalizedBlocks.page": {
                              gte: pageStart,
                              lte: pageEnd,
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            })),
            filter: baseFilters,
          },
        },
        size: remaining,
        _source: true,
      }, { signal })

      for (const hit of pageRes.hits.hits) {
        const chunk = hit._source as unknown as Chunk
        const key = `${chunk.documentId}\0${chunk.id}`
        if (hydratedKeys.has(key)) continue
        hydratedKeys.add(key)
        results.push({
          chunk,
          score: hit._score ?? 0,
          source: "pageIndex" as const,
          wikilinks: [],
        })
        if (results.length >= topK) break
      }
    }

    return results.slice(0, topK)
  }

  async rerank(query: string, results: RetrievalResult[], signal?: AbortSignal): Promise<RetrievalResult[]> {
    const reranker = this.dependencies.reranker
    if (!reranker) {
      // No dedicated reranker configured. Treated exactly like a provider
      // failure so the caller degrades visibly — never silently.
      throw new RerankerNotConfiguredError()
    }
    return reranker.rerank(query, results, signal)
  }

  async loadParents(
    identities: Array<{ documentId: string; id: string }>,
    accessContext?: AccessContext,
    retrievalScope?: RetrievalScope,
    signal?: AbortSignal
  ): Promise<Chunk[]> {
    if (identities.length === 0) return []
    // Ticket 07 (KB-03C): an explicit empty scope means "no knowledge
    // context" — parent expansion returns nothing even on a direct call
    // (the dispatch layer already short-circuits before reaching here).
    if (hasNoKnowledgeContext(retrievalScope)) return []
    // Ticket 07 (KB-03C): parent expansion identities derive from already
    // scope-filtered children, but the ES query re-checks the knowledge scope
    // (like it re-checks the AccessContext) so a stale or collided identity
    // can never reintroduce content filtered from primary retrieval.
    const aclFilters = [
      ...accessContextFilter(accessContext),
      ...knowledgeBaseFilter(retrievalScope),
    ]
    const res = await this.dependencies.es.search({
      index: this.indexName,
      query: {
        bool: {
          minimum_should_match: 1,
          should: identities.map(({ documentId, id }) => ({
            bool: {
              must: [
                { term: { documentId } },
                { term: { id } },
                { term: { kind: "parent" } },
              ],
            },
          })),
          ...(aclFilters.length > 0 ? { filter: aclFilters } : {}),
        },
      },
      size: identities.length,
      _source: true,
    }, { signal })
    return res.hits.hits.map((hit) => hit._source as unknown as Chunk)
  }
}

export function parseGraphProvenance(values: unknown): NonNullable<
  RetrievalResult["wikilinks"][number]["provenance"]
> {
  if (!Array.isArray(values)) return []
  const provenance = new Map<string, NonNullable<
    RetrievalResult["wikilinks"][number]["provenance"]
  >[number]>()
  for (const value of values) {
    if (typeof value !== "string") continue
    try {
      const parsed = JSON.parse(value)
      if (!Array.isArray(parsed)) continue
      const item = parsed.length === 2 && parsed.every((part) => typeof part === "string")
        ? { documentId: parsed[0], chunkId: parsed[1] }
        : parsed.length === 4 &&
            parsed.slice(0, 3).every((part) => typeof part === "string") &&
            Array.isArray(parsed[3]) &&
            parsed[3].every((part) => typeof part === "string")
          ? {
              documentId: parsed[0],
              chunkId: parsed[1],
              tenantId: parsed[2],
              allowedGroups: parsed[3],
            }
          // Ticket 03 (KB-02A): current writers append knowledgeBaseId as the
          // 6th element (index 5); the leading five keep their meaning. The
          // 2/4-element legacy branches above are untouched.
          : parsed.length === 6 &&
              parsed.slice(0, 3).every((part) => typeof part === "string") &&
              Array.isArray(parsed[3]) &&
              parsed[3].every((part) => typeof part === "string") &&
              typeof parsed[5] === "string"
            ? {
                documentId: parsed[0],
                chunkId: parsed[1],
                tenantId: parsed[2],
                allowedGroups: parsed[3],
                knowledgeBaseId: parsed[5],
              }
            : null
      if (!item) continue
      const key = `${item.documentId}\0${item.chunkId}`
      const existing = provenance.get(key)
      // Ticket 06 (KB-03B): the same chunk can appear once untagged and once
      // tagged when a re-ingestion appends to the same relation (store.ts
      // MERGE dedups by the JSON string only). The most-tagged record must
      // win — a 4-element entry outranking a 6-element one would make an
      // in-scope chunk unselectable under an explicit knowledge scope.
      const tagRank = (entry: { tenantId?: string; knowledgeBaseId?: string }) =>
        (entry.tenantId !== undefined ? 1 : 0) +
        (entry.knowledgeBaseId !== undefined ? 1 : 0)
      if (!existing || tagRank(item) > tagRank(existing)) {
        provenance.set(key, item)
      }
    } catch {
      continue
    }
  }
  return [...provenance.values()]
}

const RETRIEVAL_PREVIEW_RESULTS = 25
const RETRIEVAL_PREVIEW_CHARS = 160

/** LO-12: bounded retrieval preview (25 results × 160 chars). */
export function retrievalPreview(results: RetrievalResult[]): string[] {
  return results.slice(0, RETRIEVAL_PREVIEW_RESULTS).map((result) => {
    const content = result.chunk?.content ?? ""
    return content.length > RETRIEVAL_PREVIEW_CHARS ? content.slice(0, RETRIEVAL_PREVIEW_CHARS) : content
  })
}

export class SearcherImpl implements Searcher {
  constructor(
    private operations: SearchOperations,
    /**
     * Ticket 22 (ATT-01): the session-scoped attachment channel. Optional —
     * a deployment without attachments (or an evaluation scope) simply has no
     * attachment evidence, and a search without `options.attachments` never
     * calls it at all.
     */
    private attachments?: AttachmentSearchOperations,
    /**
     * Ticket 31 (FAQ-01B): the knowledge-scoped FAQ evidence channel.
     * Optional — a composition without the FAQ service (evaluation scopes,
     * probes) never runs it. Unlike attachments, FAQ entries live INSIDE
     * knowledge bases, so an explicit empty knowledge scope has no FAQ
     * channel either.
     */
    private faqEvidence?: FaqEvidenceOperations,
    /**
     * Ticket 36 (WEB-01): the web-evidence adapter. Optional — a composition
     * without it (evaluation scopes, probes) never fetches URLs or calls
     * Tavily. The channel runs when the query text carries a URL (safe
     * server-side fetch of what the user pasted) or the run opted into
     * configured web search (`webRequested`).
     */
    private webEvidence?: WebEvidenceOperations,
    /**
     * LO-12: retrieval preview observation. Optional — with tracing off the
     * searcher behaves exactly as before.
     */
    private tracing?: TracingRuntime,
  ) {}

  async search(query: Query, options?: SearchOptions): Promise<SearchOutcome> {
    const operation = this.tracing?.startOperation("retrieval.search", {
      "retrieval.query_length": query.text.length,
      // A retrieval is a `retriever`, not a generic span: Langfuse evaluators
      // and dashboards can then target retrieval steps directly.
      "langfuse.observation.type": "retriever",
    })
    operation?.setAttributes({ "langfuse.observation.input": query.text })
    try {
      const outcome = await this.searchInternal(query, options)
      operation?.end({
        outcome: "ok",
        attributes: {
          "retrieval.status": outcome.status,
          "retrieval.result_count": outcome.results.length,
          // Retrieval metadata is filterable in Langfuse; the full text stays
          // in the bounded preview below.
          "langfuse.observation.metadata.result_count": String(outcome.results.length),
          "langfuse.observation.metadata.status": outcome.status,
          ...((outcome.degradationReasons?.length ?? 0) > 0
            ? { "langfuse.observation.metadata.degradation_reasons": (outcome.degradationReasons ?? []).join(",") }
            : {}),
          // Bounded preview: 25 results × 160 chars, never the full corpus.
          "langfuse.observation.output": JSON.stringify(retrievalPreview(outcome.results)),
        },
      })
      return outcome
    } catch (error) {
      operation?.end({
        outcome: "error",
        message: error instanceof Error ? error.message.slice(0, 200) : "retrieval failed",
      })
      throw error
    }
  }

  private async searchInternal(query: Query, options?: SearchOptions): Promise<SearchOutcome> {
    const hypothesis = options?.hypothesis
    const graphSeeds = options?.graphSeeds
    const accessContext = options?.accessContext
    // Ticket 22 (ATT-01): the run's own session. It is the ONLY input to the
    // attachment channel, so this search can only ever see this session's
    // temporary files.
    const attachmentSessionId = options?.attachments?.sessionId
    // Ticket 05 (KB-03A): the server-computed knowledge scope. Vector and BM25
    // enforce it here; graph and PageIndex follow in Ticket 06.
    const retrievalScope = options?.retrievalScope
    // P7.2: honor cancellation at retrieval stage boundaries. When the
    // signal is already aborted at entry, reject immediately — no ES/Neo4j
    // queries are issued. Mid-run aborts are checked after allSettled and
    // after rerank so downstream work stops at the next boundary.
    const signal = options?.signal
    if (signal?.aborted) {
      const err = new Error("Answer run cancelled at GATE 1 (retrieval entry)")
      err.name = "AbortError"
      throw err
    }
    // Ticket 06: Resolve the caller's channel selection. undefined → all four
    // (backward compat); non-empty subset → only the requested channels.
    const selectedChannels = validateChannelSelection(options?.channels)
    const selectedSet = new Set<RetrievalChannel>(selectedChannels)
    const unselectedChannels = ALL_RETRIEVAL_CHANNELS.filter(
      (ch) => !selectedSet.has(ch)
    )
    // Ticket 14 (RET-01): the debug trace — the same implementation runs, only
    // instrumented. Ranks are 1-based stage positions.
    const debug = options?.debug === true
    const searchStarted = performance.now()
    const channelStages: RetrievalDebugTrace["channels"] = []
    const debugCandidate = (result: RetrievalResult, rank: number, score: number | null): DebugCandidate => ({
      rank,
      chunkId: result.chunk.id,
      documentId: result.chunk.documentId,
      title: typeof result.chunk.metadata.title === "string"
        ? (result.chunk.metadata.title as string).slice(0, 200)
        : "",
      excerpt: result.chunk.content.slice(0, 300),
      score,
    })
    // Ticket 05 (KB-03A): an explicit empty scope means "no knowledge context",
    // and that promise belongs to the whole search, not to two of its four
    // channels. Graph and PageIndex receive their own knowledge filter in
    // Ticket 06, so dispatching them here would answer from knowledge the
    // caller explicitly excluded. Nothing is queried at all; the outcome is the
    // same honest "insufficient" a caller gets when every channel fails, and
    // the existing Answer path turns it into an honest refusal. This guard is
    // what makes the empty-scope contract fail-closed rather than best-effort.
    // Ticket 22 (ATT-01): a session-scoped attachment channel is the ONE
    // exception to the empty-knowledge-context guard. "No knowledge context"
    // says nothing about the caller's OWN temporary files: an empty knowledge
    // selection with attachments still answers from those attachments alone,
    // and the knowledge channels still return nothing.
    const attachmentRunner =
      attachmentSessionId && this.attachments && accessContext
        ? {
            name: "attachment" as const,
            run: () =>
              this.attachments!.search({
                sessionId: attachmentSessionId,
                tenantId: accessContext.tenantId,
                subjectId: accessContext.subjectId,
                query: query.text,
                limit: CHANNEL_TOP_K,
              }),
          }
        : undefined
    // Ticket 31 (FAQ-01B): the FAQ channel runs only inside a real knowledge
    // scope — FAQ entries are knowledge, so "no knowledge context" excludes
    // them too (unlike the attachment exception above). Merged BEFORE fusion
    // and rerank so the published ordering stays honest about what scored it.
    const faqRunner =
      this.faqEvidence && accessContext && retrievalScope && !hasNoKnowledgeContext(retrievalScope)
        ? {
            name: "faq" as const,
            run: () =>
              this.faqEvidence!.search({
                tenantId: accessContext.tenantId,
                knowledgeBaseIds: [...retrievalScope.knowledgeBaseIds],
                query: query.text,
                limit: FAQ_EVIDENCE_LIMIT,
              }),
          }
        : undefined
    // Ticket 36 (WEB-01): the web channel runs when the composition wired a
    // web adapter AND the run carries web intent — a URL in the query text
    // (the user's own pasted link, fetched server-side through the shared
    // safe fetcher) or an explicit web-search opt-in. Like attachments, it is
    // NOT knowledge: an empty knowledge scope does not exclude it, and a web
    // result alone can legitimately be the remaining evidence.
    const webRequested = options?.webRequested === true
    let webUnconfiguredDetail: string | undefined
    const webRunner =
      this.webEvidence && (webRequested || containsWebUrl(query.text))
        ? {
            name: "web" as const,
            run: async (): Promise<RetrievalResult[]> => {
              const outcome = await this.webEvidence!.search({
                message: query.text,
                query: query.text,
                requested: webRequested,
                ...(signal ? { signal } : {}),
              })
              if (outcome.status === "unconfigured") {
                webUnconfiguredDetail = outcome.detail ?? "web search is not configured"
              }
              return outcome.results.slice(0, WEB_EVIDENCE_LIMIT)
            },
          }
        : undefined
    if (hasNoKnowledgeContext(retrievalScope) && !attachmentRunner && !webRunner) {
      return {
        status: "insufficient",
        results: [],
        // No channel failed — none ran. Reporting them as unavailable would
        // blame the channels for a scope decision the caller made.
        unavailableChannels: [],
        // DR-22: an empty scope is not an outage. The explicit reason lets the
        // trace distinguish "nothing was read" from "every channel failed".
        degradationReasons: ["no_knowledge_scope"],
        ...(unselectedChannels.length > 0 ? { unselectedChannels } : {}),
        ...(debug ? { debug: { channels: [], fused: { elapsedMs: 0, rawCandidateCount: 0, distinctCount: 0, candidates: [] }, totalMs: performance.now() - searchStarted } } : {}),
      }
    }
    const allChannelRunners: Array<{
      name: RetrievalChannel
      run: () => Promise<RetrievalResult[]>
    }> = [
      {
        name: "vector",
        run: () => this.operations.vectorSearch(query, CHANNEL_TOP_K, hypothesis, accessContext, retrievalScope, signal),
      },
      {
        name: "bm25",
        run: () => this.operations.bm25Search(query, CHANNEL_TOP_K, accessContext, retrievalScope, signal),
      },
      {
        name: "graph",
        run: () => this.operations.graphSearch(query, CHANNEL_TOP_K, graphSeeds, accessContext, retrievalScope, signal),
      },
      {
        name: "pageIndex",
        run: () =>
          this.operations.pageIndexSearch(
            query,
            CHANNEL_TOP_K,
            accessContext,
            retrievalScope,
            signal,
            { allowLlm: selectedChannels.length === 1 }
          ),
      },
    ]
    const selectedRunners = allChannelRunners.filter(({ name }) => selectedSet.has(name))
    // Ticket 22 (ATT-01): the attachment channel runs whenever the run
    // carries a session — it is not part of the caller's channel selection,
    // because it is not knowledge the caller may or may not read: it is the
    // caller's OWN temporary context.
    // Ticket 31 (FAQ-01B): same for the FAQ channel — it is not selectable;
    // it runs exactly when the run has a live knowledge scope to read FAQ
    // entries from.
    const runnersToRun = [
      ...selectedRunners,
      ...(attachmentRunner ? [attachmentRunner] : []),
      ...(faqRunner ? [faqRunner] : []),
      ...(webRunner ? [webRunner] : []),
    ]
    const channelRunners = runnersToRun
      .map(({ name, run }) => ({
        name,
        run: async (): Promise<RetrievalResult[]> => {
          if (!debug) return run()
          // Ticket 14 (RET-01): time the channel and record its raw ranks.
          const started = performance.now()
          try {
            const value = await run()
            channelStages.push({
              channel: name,
              ok: true,
              elapsedMs: performance.now() - started,
              candidates: value
                .filter(({ chunk }) => chunk.metadata.kind !== "parent")
                .map((result, index) => debugCandidate(result, index + 1, result.score)),
            })
            return value
          } catch (error) {
            channelStages.push({
              channel: name,
              ok: false,
              // Ticket 14 (RET-01): bounded — driver messages can embed
              // endpoints; the trace is bounded like every other field.
              error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
              elapsedMs: performance.now() - started,
              candidates: [],
            })
            throw error
          }
        },
      }))
    const settled = await Promise.allSettled(channelRunners.map(({ run }) => run()))
    // P7.2: if the signal aborted while channel fetches were in flight,
    // stop downstream work (rerank/parent-load) at this boundary.
    if (signal?.aborted) {
      const err = new Error("Answer run cancelled at GATE 1 (after retrieval)")
      err.name = "AbortError"
      throw err
    }
    const unavailableChannels: RetrievalChannel[] = []
    const resultSets: RetrievalResult[][] = []

    for (let index = 0; index < settled.length; index += 1) {
      const result = settled[index]
      if (result.status === "fulfilled") {
        resultSets.push(result.value.filter(({ chunk }) =>
          chunk.metadata.kind !== "parent"
        ))
        continue
      }

      const channel = channelRunners[index].name
      unavailableChannels.push(channel)
      const message = result.reason instanceof Error
        ? result.reason.message
        : String(result.reason)
      console.warn(`[search] ${channel} channel unavailable:`, message)
    }

    if (unavailableChannels.length === channelRunners.length) {
      return {
        status: "insufficient",
        results: [],
        unavailableChannels,
        ...(unselectedChannels.length > 0
          ? { unselectedChannels }
          : {}),
        ...(debug
          ? {
              debug: {
                channels: orderedStages(channelStages),
                fused: { elapsedMs: 0, rawCandidateCount: 0, distinctCount: 0, candidates: [] },
                totalMs: performance.now() - searchStarted,
              },
            }
          : {}),
      }
    }
    // Ticket 05's empty-scope promise still holds: an empty knowledge scope
    // with NO useful attachment evidence stays the honest "insufficient", not
    // a silent "ok" with nothing in it. (The attachment channel was the only
    // reason this search skipped the early return.)
    if (hasNoKnowledgeContext(retrievalScope) && resultSets.every((set) => set.length === 0)) {
      return {
        status: "insufficient",
        results: [],
        unavailableChannels,
        // DR-22: same explicit scope decision as the early return above.
        degradationReasons: ["no_knowledge_scope"],
        ...(unselectedChannels.length > 0 ? { unselectedChannels } : {}),
        ...(debug
          ? {
              debug: {
                channels: orderedStages(channelStages),
                fused: { elapsedMs: 0, rawCandidateCount: 0, distinctCount: 0, candidates: [] },
                totalMs: performance.now() - searchStarted,
              },
            }
          : {}),
      }
    }

    const fusionStarted = performance.now()
    const fused = rrf(resultSets)
    const fusionElapsed = performance.now() - fusionStarted
    // Ticket 03: the published ordering carries its own score source. A fused
    // fallback is never presented as a dedicated-rerank result.
    let reranked = fused
    let rerankerFailed = false
    let ordering: RetrievalOrdering
    let rerankStage: RetrievalDebugTrace["rerank"]
    if (fused.length < RERANK_MIN_CANDIDATES) {
      ordering = { source: "fused", reason: "below_threshold" }
      rerankStage = debug
        ? { applied: false, reason: "below_threshold", elapsedMs: 0 }
        : undefined
    } else {
      const rerankStarted = performance.now()
      try {
        reranked = await this.operations.rerank(query.text, fused, signal)
        ordering = { source: "dedicated_rerank" }
        rerankStage = debug
          ? {
              applied: true,
              elapsedMs: performance.now() - rerankStarted,
              candidates: reranked.map((result, index) => debugCandidate(result, index + 1, result.score)),
            }
          : undefined
      } catch (error) {
        // P7.2: a cancellation that fires mid-rerank must terminate the run,
        // not degrade to "reranker unavailable" — aborts are rethrown so the
        // run converges to the single AbortError terminal.
        if (signal?.aborted) throw error
        rerankerFailed = true
        const reason = error instanceof RerankerNotConfiguredError ? "not_configured" : "unavailable"
        ordering = { source: "fused", reason }
        rerankStage = debug
          ? { applied: false, reason, elapsedMs: performance.now() - rerankStarted }
          : undefined
        const message = error instanceof Error ? error.message : String(error)
        console.warn("[search] reranker unavailable:", message)
      }
    }
    const results = reranked.slice(0, RESULT_TOP_K)
    const identities = [...new Map(
      results.flatMap(({ chunk }) => chunk.parentId
        ? [[`${chunk.documentId}\0${chunk.parentId}`, {
            documentId: chunk.documentId,
            id: chunk.parentId,
          }] as const]
        : [])
    ).values()]
    let parentExpansionFailed = false
    let parents: Chunk[] = []
    try {
      parents = await this.operations.loadParents(identities, accessContext, retrievalScope, signal)
    } catch (error) {
      // P7.2: same boundary as rerank — a mid-parent-load cancellation
      // terminates the run instead of degrading to
      // "parent expansion unavailable".
      if (signal?.aborted) throw error
      parentExpansionFailed = true
      const message = error instanceof Error ? error.message : String(error)
      console.warn("[search] parent expansion unavailable:", message)
    }
    const parentsById = new Map(parents.map((parent) => [
      `${parent.documentId}\0${parent.id}`,
      parent,
    ]))
    if (identities.some(({ documentId, id }) =>
      !parentsById.has(`${documentId}\0${id}`)
    )) {
      parentExpansionFailed = true
    }
    for (const result of results) {
      if (result.chunk.parentId) {
        result.parentChunk = parentsById.get(
          `${result.chunk.documentId}\0${result.chunk.parentId}`
        )
      }
    }
    const graphBudget = selectedSet.has("graph")
      ? {
          seeds: Array.isArray(graphSeeds)
            ? graphSeeds.map((s) => String(s)).filter((s) => s.length > 0).slice(0, 16)
            : [],
          hops: GRAPH_HOPS,
          candidates: CHANNEL_TOP_K * GRAPH_CANDIDATE_MULTIPLIER,
        }
      : undefined
    const degradationReasons: string[] = []
    if (parentExpansionFailed) degradationReasons.push("parent_expansion_unavailable")
    // DR-22: a missing rerank configuration and a provider failure are different
    // facts. The published ordering already carries `not_configured` vs
    // `unavailable`; the trace reason must agree with it instead of collapsing
    // both into one "unavailable" string.
    if (rerankerFailed) {
      degradationReasons.push(
        ordering.source === "fused" && ordering.reason === "not_configured"
          ? "reranker_not_configured"
          : "reranker_unavailable"
      )
    }
    // Ticket 36 (WEB-01): web search that was asked for but not configured is
    // reported honestly — it is an absence of capability, not a channel
    // failure, so the other channels are unaffected and the status only
    // degrades when this search actually carried web intent.
    const webUnconfigured = webUnconfiguredDetail !== undefined
    if (webUnconfigured) degradationReasons.push("web_unconfigured")
    return {
      status: unavailableChannels.length === 0 && !parentExpansionFailed && !rerankerFailed && !webUnconfigured
        ? "ok"
        : "degraded",
      results,
      unavailableChannels,
      ordering,
      ...(graphBudget ? { graphBudget } : {}),
      ...(degradationReasons.length > 0
        ? { degradationReasons }
        : {}),
      ...(webUnconfiguredDetail !== undefined
        ? { webDetail: webUnconfiguredDetail }
        : {}),
      ...(unselectedChannels.length > 0
        ? { unselectedChannels }
        : {}),
      ...(debug
        ? {
            debug: {
              channels: orderedStages(channelStages),
              fused: {
                elapsedMs: fusionElapsed,
                rawCandidateCount: resultSets.reduce((sum, set) => sum + set.length, 0),
                distinctCount: fused.length,
                candidates: fused.map((result, index) => debugCandidate(result, index + 1, null)),
              },
              ...(rerankStage ? { rerank: rerankStage } : {}),
              totalMs: performance.now() - searchStarted,
            },
          }
        : {}),
    }
  }
}

/**
 * Ticket 14 (RET-01): channels run concurrently, so the trace is assembled in
 * the declared channel order, not completion order.
 */
function orderedStages(stages: RetrievalDebugTrace["channels"]): RetrievalDebugTrace["channels"] {
  const order = new Map(ALL_RETRIEVAL_CHANNELS.map((channel, index) => [channel, index]))
  return [...stages].sort(
    (left, right) => (order.get(left.channel) ?? 0) - (order.get(right.channel) ?? 0)
  )
}
