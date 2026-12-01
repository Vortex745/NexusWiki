import type { estypes } from "@elastic/elasticsearch"
import type { AccessContext } from "../../access/context"
import type { Chunk, RetrievalResult } from "../../types"
import type { RetrievalScope } from "../../types/retrieval_scope"
import { accessContextFilter, activeTermsFilterFor, childFilter, hasNoKnowledgeContext, knowledgeBaseFilter } from "../search/searcher"
import { interleave, tokenize, type ExpansionTerm } from "./text"

export interface LexicalCandidate {
  key: string
  esId: string
  result: RetrievalResult
}

interface LexicalScope {
  accessContext?: AccessContext
  retrievalScope?: RetrievalScope
  signal?: AbortSignal
}

export function chunkKey(chunk: Pick<Chunk, "documentId" | "id">): string {
  return `${chunk.documentId}\0${chunk.id}`
}

function candidates(hits: estypes.SearchHit<Chunk>[]): LexicalCandidate[] {
  return hits.flatMap(({ _source: chunk, _id, _score }) => chunk ? [{
    key: chunkKey(chunk),
    esId: _id ?? `${chunk.documentId}:${chunk.id}`,
    result: { chunk, score: _score ?? 0, source: "bm25", wikilinks: [] },
  }] : [])
}

function questionClauses(text: string): estypes.QueryDslQueryContainer[] {
  return [{ match: { content: text } }, { match: { "metadata.title": { query: text, boost: 1.5 } } }]
}

function termClause({ term, kind }: ExpansionTerm): estypes.QueryDslQueryContainer {
  const clauses = ["content", "metadata.title"].map((field) =>
    kind === "name_phrase" || /\p{Script=Han}/u.test(term)
      ? { match_phrase: { [field]: term } }
      : { match: { [field]: term } },
  )
  return { bool: { should: clauses, minimum_should_match: 1 } }
}

interface LexicalClient {
  search(request: estypes.SearchRequest, options: { signal?: AbortSignal }): Promise<estypes.SearchResponse<Chunk>>
  msearch(request: estypes.MsearchRequest, options: { signal?: AbortSignal }): Promise<estypes.MsearchResponse<Chunk>>
}

export class EsSagLexicalStore {
  constructor(
    private readonly es: LexicalClient,
    private readonly index: string,
    private readonly activeDocIds: () => readonly string[],
  ) {}

  private filters({ accessContext, retrievalScope }: LexicalScope): estypes.QueryDslQueryContainer[] {
    return [childFilter(), ...activeTermsFilterFor(this.activeDocIds()), ...accessContextFilter(accessContext), ...knowledgeBaseFilter(retrievalScope)]
  }

  async initialRecall(text: string, limit: number, scope: LexicalScope): Promise<LexicalCandidate[]> {
    if (hasNoKnowledgeContext(scope.retrievalScope)) return []
    const phrases = [...new Set(tokenize(text))].filter((term) => term.length >= 2)
      .map((term) => ({ match_phrase: { content: term } }))
    const response = await this.es.search({
      index: this.index,
      query: { bool: { should: [...questionClauses(text), ...phrases], minimum_should_match: 1, filter: this.filters(scope) } },
      size: limit,
      _source: { excludes: ["embedding"] },
      track_total_hits: false,
      allow_partial_search_results: false,
    }, { signal: scope.signal })
    return candidates(response.hits.hits)
  }

  async documentFrequencies(terms: ExpansionTerm[], scope: LexicalScope) {
    if (hasNoKnowledgeContext(scope.retrievalScope)) return { totalChunks: 0, frequencies: new Map<string, number>() }
    const unique = [...new Map(terms.map((term) => [term.term, term])).values()]
    const filter = this.filters(scope)
    const queries = [{ match_all: {} }, ...unique.map(termClause)]
    const responses = await this.multiSearch(queries.map((query) => ({
      query: { bool: { filter, must: [query] } }, size: 0, track_total_hits: true,
    })), scope.signal)
    const totals = responses.map(({ hits }) => typeof hits.total === "number" ? hits.total : hits.total?.value ?? 0)
    return { totalChunks: totals[0], frequencies: new Map(unique.map(({ term }, i) => [term, totals[i + 1]])) }
  }

  async expansionRecall(text: string, terms: ExpansionTerm[], seen: readonly string[], limit: number, scope: LexicalScope): Promise<LexicalCandidate[]> {
    if (terms.length === 0 || hasNoKnowledgeContext(scope.retrievalScope)) return []
    const filter = this.filters(scope)
    const responses = await this.multiSearch(terms.map((term) => ({
      query: { bool: { filter, must: [termClause(term)], should: questionClauses(text), ...(
        seen.length ? { must_not: [{ ids: { values: [...seen] } }] } : {}
      ) } },
      size: limit,
      track_total_hits: false,
      _source: { excludes: ["embedding"] },
    })), scope.signal)
    return interleave(responses.map(({ hits }) => candidates(hits.hits)), limit)
  }

  private async multiSearch(queries: estypes.SearchSearchRequestBody[], signal?: AbortSignal) {
    const searches: NonNullable<estypes.MsearchRequest["searches"]> = []
    for (const query of queries) searches.push({ index: this.index, allow_partial_search_results: false }, query)
    const { responses } = await this.es.msearch({ searches }, { signal })
    if (responses.length !== queries.length) throw new Error("SAG lexical search returned incomplete results")
    return responses.map((response) => {
      if (!("hits" in response)) throw new Error("SAG lexical search failed")
      return response
    })
  }
}
