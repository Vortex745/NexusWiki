import type { Client, estypes } from "@elastic/elasticsearch"
import type { PhysicalChunkIndex } from "../../config"

/**
 * Single source of truth for the chunk-index text analysis schema.
 *
 * ES analyzers cannot be changed in place, so the runtime, migration tool and
 * tests all read the expected mapping from here. Indexes carry the schema
 * version in mappings._meta and are rejected for migration when it drifts.
 */

export const CHUNK_SCHEMA_VERSION = "cn-cjk-v1"
export const CHUNK_TEXT_ANALYZER = "cjk"
export const CHUNK_TEXT_SAG_ANALYZER = "standard"
export const CHUNK_CODE_TOKENIZER_NAME = "chunk_code_tokenizer"
export const CHUNK_CODE_ANALYZER_NAME = "chunk_code_analyzer"
export const CHUNK_CODE_PATTERN = "[A-Za-z0-9]+(?:[-._/][A-Za-z0-9]+)*"
export const PRIVATE_CHUNK_SUFFIX = "-cjk1"

export const CHUNK_TEXT_FIELD_PATHS = {
  content: "content",
  contentLiteral: "content.literal",
  contentSag: "content.sag",
  title: "metadata.title",
  titleLiteral: "metadata.title.literal",
  titleSag: "metadata.title.sag",
} as const

export const CHUNK_ANALYSIS_SETTINGS = {
  tokenizer: {
    [CHUNK_CODE_TOKENIZER_NAME]: {
      type: "pattern" as const,
      pattern: CHUNK_CODE_PATTERN,
      group: 0,
    },
  },
  analyzer: {
    [CHUNK_CODE_ANALYZER_NAME]: {
      type: "custom" as const,
      tokenizer: CHUNK_CODE_TOKENIZER_NAME,
      filter: ["lowercase"],
    },
  },
}

export const CHUNK_INDEX_META = {
  chunkSchemaVersion: CHUNK_SCHEMA_VERSION,
}

function textFieldDefinition(includeKeyword: boolean): estypes.MappingTextProperty {
  return {
    type: "text",
    analyzer: CHUNK_TEXT_ANALYZER,
    fields: {
      literal: { type: "text", analyzer: CHUNK_CODE_ANALYZER_NAME },
      sag: { type: "text", analyzer: CHUNK_TEXT_SAG_ANALYZER },
      ...(includeKeyword
        ? { keyword: { type: "keyword", ignore_above: 256 } }
        : {}),
    },
  }
}

export const CHUNK_TEXT_FIELDS = {
  content: textFieldDefinition(false),
  title: textFieldDefinition(true),
}

/** Fixed probe used to verify the live analyzer definition matches the schema. */
export const CHUNK_ANALYZER_PROBE_TEXT = "退货政策 UT-16"
export const CHUNK_CONTENT_PROBE_TOKENS = ["退货", "货政", "政策", "ut", "16"]
export const CHUNK_LITERAL_PROBE_TOKENS = ["ut-16"]

/** A mapping node as returned by indices.getMapping, narrowed for walking. */
export interface ChunkMappingNode {
  type?: string
  index?: boolean
  enabled?: boolean
  doc_values?: boolean
  search_analyzer?: string
  analyzer?: string
  properties?: Record<string, ChunkMappingNode>
  fields?: Record<string, ChunkMappingNode>
  _meta?: Record<string, unknown>
}

function textFieldConflicts(
  label: string,
  node: ChunkMappingNode | undefined,
  requireKeyword: boolean
): string[] {
  if (!node) return [`${label} mapping missing`]
  const conflicts: string[] = []
  if (node.type !== "text") {
    conflicts.push(`${label}.type=${node.type ?? "unset"}, expected text`)
  }
  if (node.analyzer !== CHUNK_TEXT_ANALYZER) {
    conflicts.push(
      `${label}.analyzer=${node.analyzer ?? "unset"}, expected ${CHUNK_TEXT_ANALYZER}`
    )
  }
  const fields = node.fields ?? {}
  const literal = fields.literal
  if (literal?.type !== "text" || literal.analyzer !== CHUNK_CODE_ANALYZER_NAME) {
    conflicts.push(
      `${label}.fields.literal=${literal?.analyzer ?? "missing"}, expected ${CHUNK_CODE_ANALYZER_NAME}`
    )
  }
  const sag = fields.sag
  if (sag?.type !== "text" || sag.analyzer !== CHUNK_TEXT_SAG_ANALYZER) {
    conflicts.push(
      `${label}.fields.sag=${sag?.analyzer ?? "missing"}, expected ${CHUNK_TEXT_SAG_ANALYZER}`
    )
  }
  for (const [name, field] of Object.entries({ main: node, literal, sag })) {
    if (field?.index === false || (field?.search_analyzer && field.search_analyzer !== field.analyzer)) {
      conflicts.push(label + "." + name + " must use the same analyzer for indexing and search")
    }
  }
  if (requireKeyword) {
    const keyword = fields.keyword
    if (keyword?.type !== "keyword" || keyword.index === false) {
      conflicts.push(`${label}.fields.keyword=${keyword?.type ?? "missing"}, expected keyword`)
    }
  }
  return conflicts
}

/** Text-mapping conflicts for an existing chunk index. Empty means compliant. */
export function chunkTextSchemaConflicts(
  mapping: ChunkMappingNode | undefined
): string[] {
  if (!mapping) return ["chunk mappings missing"]
  const conflicts: string[] = []
  if (mapping._meta?.chunkSchemaVersion !== CHUNK_SCHEMA_VERSION) {
    const version = mapping._meta?.chunkSchemaVersion
    conflicts.push(
      `mappings._meta.chunkSchemaVersion=${typeof version === "string" ? version : "unset"}, expected ${CHUNK_SCHEMA_VERSION}`
    )
  }
  conflicts.push(...textFieldConflicts("content", mapping.properties?.content, false))
  conflicts.push(
    ...textFieldConflicts(
      "metadata.title",
      mapping.properties?.metadata?.properties?.title,
      true
    )
  )
  return conflicts
}

/** Analysis-settings conflicts for the custom code tokenizer/analyzer. */
export function chunkAnalysisSettingsConflicts(analysis: unknown): string[] {
  if (!analysis || typeof analysis !== "object" || Array.isArray(analysis)) {
    return ["analysis settings missing"]
  }
  const settings = analysis as {
    tokenizer?: Record<string, unknown>
    analyzer?: Record<string, unknown>
  }
  const conflicts: string[] = []
  const tokenizer = settings.tokenizer?.[CHUNK_CODE_TOKENIZER_NAME] as
    | Record<string, unknown>
    | undefined
  if (
    !tokenizer ||
    tokenizer.type !== "pattern" ||
    tokenizer.pattern !== CHUNK_CODE_PATTERN ||
    (tokenizer.group !== 0 && tokenizer.group !== "0")
  ) {
    conflicts.push(
      `analysis.tokenizer.${CHUNK_CODE_TOKENIZER_NAME} does not match expected pattern tokenizer`
    )
  }
  const analyzer = settings.analyzer?.[CHUNK_CODE_ANALYZER_NAME] as
    | Record<string, unknown>
    | undefined
  const filter = analyzer?.filter
  if (
    !analyzer ||
    analyzer.type !== "custom" ||
    analyzer.tokenizer !== CHUNK_CODE_TOKENIZER_NAME ||
    !Array.isArray(filter) ||
    filter.length !== 1 ||
    filter[0] !== "lowercase"
  ) {
    conflicts.push(
      `analysis.analyzer.${CHUNK_CODE_ANALYZER_NAME} does not match expected custom analyzer`
    )
  }
  return conflicts
}

export const CHUNK_KEYWORD_PROPERTIES = {
  id: { type: "keyword" as const },
  documentId: { type: "keyword" as const },
  kind: { type: "keyword" as const },
  parentId: { type: "keyword" as const },
  childrenIds: { type: "keyword" as const },
  tenantId: { type: "keyword" as const },
  allowedGroups: { type: "keyword" as const },
  knowledgeBaseId: { type: "keyword" as const },
}

/**
 * Explicit `float` leaves for fractional-capable numeric values inside chunk
 * metadata (pdf parser output: per-block font size, table-overlap boxes).
 * Dynamic mapping pins the first-seen shape, so a document whose values are
 * all whole numbers pins `long` and fractional values from later documents
 * are silently truncated on ingest — JSON cannot carry a "56.0" literal to
 * keep the shapes uniform. Integer-constructed neighbors
 * (page/index/headingLevel) cannot conflict with themselves and stay
 * dynamic. Keep in sync with CHUNK_METADATA_FLOAT_LEAF_PATHS.
 */
export const CHUNK_METADATA_FLOAT_PROPERTIES = {
  normalizedBlocks: {
    type: "object" as const,
    properties: {
      boundingBox: { type: "float" as const },
      metadata: {
        type: "object" as const,
        properties: {
          fontSize: { type: "float" as const },
          overlapsTable: {
            type: "object" as const,
            properties: {
              bbox: { type: "float" as const },
            },
          },
        },
      },
    },
  },
}

/**
 * Live-mapping paths (below `metadata`) that must be mapped `float`. A leaf
 * that is missing receives an additive mapping repair. A leaf pinned to a
 * different type requires migration; never attempt an unsupported conversion.
 */
export const CHUNK_METADATA_FLOAT_LEAF_PATHS = [
  ["normalizedBlocks", "metadata", "fontSize"],
  ["normalizedBlocks", "metadata", "overlapsTable", "bbox"],
  ["normalizedBlocks", "boundingBox"],
] as const

export function chunkMapping(dimensions: number): estypes.MappingTypeMapping {
  return {
    _meta: CHUNK_INDEX_META,
    properties: {
      ...CHUNK_KEYWORD_PROPERTIES,
      content: CHUNK_TEXT_FIELDS.content,
      embedding: { type: "dense_vector", dims: dimensions, index: true, similarity: "cosine" },
      metadata: { type: "object", properties: {
        ...CHUNK_METADATA_FLOAT_PROPERTIES, title: CHUNK_TEXT_FIELDS.title,
      } },
    },
  }
}

export interface ChunkIndexInspection {
  index: PhysicalChunkIndex
  uuid: string
  found: string | null
  expected: typeof CHUNK_SCHEMA_VERSION
  conflicts: string[]
  missingAdditiveFields: string[]
  locked: boolean
}

export async function inspectChunkIndex(
  client: Client, index: PhysicalChunkIndex, dimensions: number
): Promise<ChunkIndexInspection> {
  const state = (await client.indices.get({ index }))[index]
  const settings = state?.settings?.index
  if (!settings?.uuid || state.data_stream) throw new Error("Expected a concrete chunk index with a UUID")
  const mapping = (state.mappings ?? {}) as ChunkMappingNode
  const version = mapping._meta?.chunkSchemaVersion
  const conflicts = [...chunkTextSchemaConflicts(mapping), ...chunkAnalysisSettingsConflicts(settings.analysis)]
  const properties = mapping.properties ?? {}
  const vector = properties.embedding as estypes.MappingDenseVectorProperty | undefined
  if (vector?.type !== "dense_vector" || vector.dims !== dimensions || vector.index === false ||
    (vector.similarity && vector.similarity !== "cosine")) {
    conflicts.push(`embedding must be an indexed cosine vector with ${dimensions} dimensions`)
  }
  const missingAdditiveFields: string[] = []
  for (const key of Object.keys(CHUNK_KEYWORD_PROPERTIES)) {
    if (!properties[key]) missingAdditiveFields.push(key)
    else if (properties[key].type !== "keyword" || properties[key].index === false) {
      conflicts.push(key + " must be an indexed keyword")
    }
  }
  for (const path of CHUNK_METADATA_FLOAT_LEAF_PATHS) {
    let node: ChunkMappingNode | undefined = properties.metadata
    for (const key of path) {
      if (node && ((node.type && node.type !== "object") || node.enabled === false)) {
        conflicts.push("incompatible container for metadata." + path.join("."))
        break
      }
      node = node?.properties?.[key]
    }
    const name = "metadata." + path.join(".")
    if (!node) missingAdditiveFields.push(name)
    else if (node.type !== "float" || node.doc_values === false) conflicts.push(name + " requires float docvalues")
  }
  if (!conflicts.length) {
    for (const field of Object.values(CHUNK_TEXT_FIELD_PATHS)) {
      const expected = field.endsWith(".literal") ? CHUNK_LITERAL_PROBE_TOKENS
        : field.endsWith(".sag") ? ["退", "货", "政", "策", "ut", "16"] : CHUNK_CONTENT_PROBE_TOKENS
      const result = await client.indices.analyze({ index, field, text: CHUNK_ANALYZER_PROBE_TEXT })
      if (JSON.stringify(result.tokens?.map(t => t.token)) !== JSON.stringify(expected)) {
        conflicts.push(field + " analyzer signature mismatch")
      }
    }
  }
  return {
    index, uuid: settings.uuid, found: typeof version === "string" ? version : null,
    expected: CHUNK_SCHEMA_VERSION, conflicts, missingAdditiveFields,
    locked: String(settings.blocks?.write) === "true",
  }
}
