const words = new Intl.Segmenter("zh-CN", { granularity: "word" })
const stopWords = new Set("的 了 是 在 和 与 或 哪 什么 哪个 哪些 如何 怎么 为什么 是否 这 那 一个 一种 请 我 你 他 它 吗 呢 吧 地 得 the a an of in on at to for and or is are was were be by with from which what who how when where does do did that this it as".split(" "))
const properName = /\b(?:[A-Z]\.?(?:[A-Za-z]+(?:-[A-Za-z]+)*)?)(?:[ \t]+[A-Z]\.?(?:[A-Za-z]+(?:-[A-Za-z]+)*)?)+(?=\s|[^A-Za-z]|$)/gu

export interface ExpansionTerm {
  term: string
  kind: "word" | "name_phrase"
}

interface ExpansionSeed {
  content: string
  score: number
}

export function sentences(text: string): string[] {
  return text.split(/(?<![A-Z])[.!?]\s+|[。！？]+\s*|\n+/u).map((sentence) => sentence.trim()).filter(Boolean)
}

export function tokenize(text: string): string[] {
  return [...words.segment(text.normalize("NFKC").toLowerCase())]
    .filter(({ isWordLike, segment }) => isWordLike && /[\p{L}\p{N}]/u.test(segment) && !stopWords.has(segment))
    .map(({ segment }) => segment)
}

export function namePhrases(text: string): ExpansionTerm[] {
  return [...text.normalize("NFKC").matchAll(properName)].map(([name]) => ({
    term: name.toLowerCase().replace(/[.-]/g, " ").trim().replace(/\s+/g, " "),
    kind: "name_phrase",
  }))
}

export function collectExpansionTerms(query: string, frontier: readonly ExpansionSeed[]) {
  const queryTerms = new Set(tokenize(query))
  const seeds = frontier.map((seed) => {
    const terms = new Map<string, { term: ExpansionTerm; tf: number; contexts: Set<string>[] }>()
    for (const sentence of sentences(seed.content)) {
      const tokens = tokenize(sentence)
      const context = new Set(tokens.filter((term) => queryTerms.has(term)))
      const occurrences: ExpansionTerm[] = tokens.map((term) => ({ term, kind: "word" }))
      occurrences.push(...namePhrases(sentence))
      const counted = new Set<string>()
      for (const term of occurrences) {
        if (term.term.split(" ").every((word) => queryTerms.has(word))) continue
        const entry = terms.get(term.term) ?? { term, tf: 0, contexts: [] }
        entry.tf++
        if (!counted.has(term.term)) entry.contexts.push(context)
        counted.add(term.term)
        terms.set(term.term, entry)
      }
    }
    return { score: seed.score, terms }
  })
  const candidates = new Map<string, { term: ExpansionTerm; priority: number }>()
  for (const seed of seeds) {
    for (const [key, entry] of seed.terms) {
      const priority = entry.tf * (1 + entry.contexts.reduce((max, context) => Math.max(max, context.size), 0))
      if (priority > (candidates.get(key)?.priority ?? 0)) candidates.set(key, { term: entry.term, priority })
    }
  }
  const lookup = [...candidates.values()]
    .sort((a, b) => b.priority - a.priority || a.term.term.localeCompare(b.term.term, "en"))
    .slice(0, 60).map(({ term }) => term)
  lookup.push(...[...queryTerms].map((term): ExpansionTerm => ({ term, kind: "word" })))
  return { seeds, lookup }
}

export function extractExpansionTerms(
  query: string, frontier: readonly ExpansionSeed[], totalChunks: number,
  docFrequencies: ReadonlyMap<string, number>, limit: number,
  expansion = collectExpansionTerms(query, frontier),
): ExpansionTerm[] {
  const idf = (term: string) => {
    const df = docFrequencies.get(term) ?? 0
    return df > 0 ? Math.log1p((totalChunks - df + 0.5) / (df + 0.5)) : 0
  }
  const maxScore = Math.max(0, ...expansion.seeds.map(({ score }) => score))
  const scored = new Map<string, { term: ExpansionTerm; score: number }>()
  for (const seed of expansion.seeds) {
    const seedWeight = 0.5 + 0.5 * (maxScore > 0 ? seed.score / maxScore : 0)
    for (const [key, { term, tf, contexts }] of seed.terms) {
      const rarity = idf(key)
      if (rarity === 0) continue
      const maxContext = contexts.reduce((max, context) => Math.max(max, [...context].reduce((sum, word) => sum + idf(word), 0)), 0)
      const score = (1 + Math.log(tf)) * rarity * (1 + maxContext) * seedWeight
      if (score > (scored.get(key)?.score ?? 0)) scored.set(key, { term, score })
    }
  }
  return [...scored.values()].sort((a, b) => b.score - a.score || a.term.term.localeCompare(b.term.term, "en"))
    .slice(0, limit).map(({ term }) => term)
}

export function interleave<T extends { key: string }>(lists: T[][], limit: number): T[] {
  const result = new Map<string, T>()
  for (let rank = 0; rank < limit && result.size < limit; rank++) {
    for (const list of lists) {
      const candidate = list[rank]
      if (candidate && !result.has(candidate.key)) result.set(candidate.key, candidate)
      if (result.size === limit) break
    }
  }
  return [...result.values()]
}
