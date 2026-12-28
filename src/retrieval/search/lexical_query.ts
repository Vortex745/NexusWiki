import type { estypes } from "@elastic/elasticsearch"
import { CHUNK_TEXT_FIELD_PATHS as fields } from "../../ingestion/storage/chunk_index_schema"
import type { ExpansionTerm } from "../sag/text"

type Clause = estypes.QueryDslQueryContainer

// Restrict the mandatory literal phrase to standalone codes and compact model
// names. A natural-language question containing a code still needs full recall.
function isCompactCode(text: string): boolean {
  return /^[a-z0-9][a-z0-9._/ -]*$/i.test(text) && /[\d._/-]/.test(text) &&
    (!text.includes(" ") || /^[A-Za-z]+ +[A-Za-z0-9._/-]*\d[A-Za-z0-9._/-]*(?: +[A-Za-z]+)?$/.test(text))
}

export function chunkTextQuery(text: string): Clause {
  const query = text.trim()
  if (!query) return { match_none: {} }
  const sag = [fields.contentSag, fields.titleSag].map(field => ({
    match_phrase: { [field]: { query, boost: 2 } },
  }))
  if (/^\p{Script=Han}$/u.test(query)) {
    return { bool: { should: sag, minimum_should_match: 1 } }
  }

  const primary = { query, minimum_should_match: "3<35%" }
  const content = [
    { match: { [fields.content]: primary } },
    { match_phrase: { [fields.content]: { query, boost: 3 } } },
  ]
  const title = [
    { match: { [fields.title]: { ...primary, boost: 1.5 } } },
    { match_phrase: { [fields.title]: { query, boost: 3 } } },
  ]
  const bodyCode = { [fields.contentLiteral]: { query, boost: 4 } }
  const titleCode = { [fields.titleLiteral]: { query, boost: 2 } }
  if (isCompactCode(query)) {
    return { bool: {
      must: [{ bool: {
        should: [{ match_phrase: bodyCode }, { match_phrase: titleCode }],
        minimum_should_match: 1,
      } }],
      should: [...content, ...title, ...sag],
    } }
  }
  return { bool: {
    should: [...content, { match: bodyCode }, ...title, { match: titleCode }, ...sag],
    minimum_should_match: 1,
  } }
}

export function chunkExpansionQuery({ term, kind }: ExpansionTerm): Clause {
  const query = term.trim()
  if (!query) return { match_none: {} }
  const phrase = kind === "name_phrase" || /\p{Script=Han}/u.test(query)
  const code = !phrase && isCompactCode(query)
  const paths = phrase ? [fields.contentSag, fields.titleSag]
    : code ? [fields.contentLiteral, fields.titleLiteral] : [fields.content, fields.title]
  const should = paths.map(field => phrase || code
    ? { match_phrase: { [field]: query } }
    : { match: { [field]: query } })
  return { bool: { should, minimum_should_match: 1 } }
}
