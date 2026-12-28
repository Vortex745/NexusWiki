import { createHash, randomUUID } from "node:crypto"
import type { Client, estypes } from "@elastic/elasticsearch"
import { z } from "zod"
import { resolveChunkIndexName, type PhysicalChunkIndex } from "../../config"
import { isWorkspaceTenant, parseWorkspaceChunkIndex, workspaceChunkIndexName } from "../../models/workspace_profiles"
import {
  CHUNK_ANALYSIS_SETTINGS, CHUNK_INDEX_META, CHUNK_KEYWORD_PROPERTIES, CHUNK_METADATA_FLOAT_LEAF_PATHS,
  CHUNK_SCHEMA_VERSION, CHUNK_TEXT_FIELD_PATHS, CHUNK_TEXT_FIELDS, inspectChunkIndex,
} from "./chunk_index_schema"

const FLOAT_PATHS = CHUNK_METADATA_FLOAT_LEAF_PATHS.map(path => ["metadata", ...path].join("."))
const EVAL_PREFIX = "kefu-rag-chunks-eval-"

export class ChunkIndexMigrationError extends Error {
  constructor(message: string, readonly exit = 3) { super(message) }
}

export function validateNode(node: string): void {
  const url = URL.parse(node)
  if (!url || !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ChunkIndexMigrationError("Expected loopback development cluster URL", 2)
  }
}

export function physical(name: string): PhysicalChunkIndex {
  if (name && name.trim() === name && !name.startsWith(".") && !name.startsWith(EVAL_PREFIX)) {
    try { return resolveChunkIndexName(name) } catch { /* report a fixed diagnostic */ }
  }
  throw new ChunkIndexMigrationError("Expected an explicit physical business or workspace index", 2)
}

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)
const nameSchema = z.string().transform(physical)
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const identity = z.object({
  role: z.enum(["business", "private"]), tenantId: z.string().min(1).optional(),
  source: nameSchema, target: nameSchema, sourceUUID: key, embeddingDimensions: z.number().int().positive(),
})
const entry = identity.extend({
  originalWriteBlock: z.literal(false).optional(), sourceLocked: z.boolean().nullable().optional(),
  manifestSha256: sha.optional(), sourceMappingSha256: sha.optional(), sourceCount: z.number().int().nonnegative().optional(),
})
const verified = identity.extend({
  runId: key, clusterUUID: key, groupSha256: sha, targetUUID: key, manifestSha256: sha,
  mappingSha256: sha, sourceLocked: z.literal(true), targetLocked: z.literal(true),
  phase: z.enum(["verified", "already_verified"]),
})
const group = z.object({
  runId: key, clusterUUID: key, entries: z.array(entry).min(1),
  phase: z.enum(["input", "frozen"]).default("input"), groupSha256: sha.optional(),
  reports: z.array(verified).default([]),
})
export type MigrationManifest = z.infer<typeof group>
type Entry = z.infer<typeof entry>
type Proof = z.infer<typeof verified>
type Checkpoint = (state: object) => void

export function parseManifest(input: unknown): MigrationManifest {
  if (input && typeof input === "object" && "receipt" in input) {
    const report = verified.safeParse(input)
    const receipt = group.safeParse(input.receipt)
    if (!report.success || !receipt.success || receipt.data.entries.length !== 1) {
      throw new ChunkIndexMigrationError("Expected a single verified receipt", 2)
    }
    input = { ...receipt.data, reports: [report.data] }
  }
  if (input && typeof input === "object" && "phase" in input && input.phase === "discovered") {
    input = { ...input, phase: "input" }
  }
  const parsed = group.safeParse(input)
  if (!parsed.success) throw new ChunkIndexMigrationError("Invalid migration manifest", 2)
  const manifest = parsed.data
  if (manifest.phase === "input" && (manifest.reports.length || manifest.groupSha256 ||
    manifest.entries.some(e => e.sourceLocked !== undefined || e.originalWriteBlock !== undefined ||
      e.sourceMappingSha256 || e.sourceCount !== undefined || e.manifestSha256))) {
    throw new ChunkIndexMigrationError("Expected clean input without receipts", 2)
  }
  const names = new Set<string>()
  for (const row of manifest.entries) {
    const { source, target, tenantId } = row
    if (names.has(source) || names.has(target)) throw new ChunkIndexMigrationError("Overlapping index assignments", 2)
    names.add(source)
    names.add(target)
    if (row.role === "private") {
      if (!tenantId || !isWorkspaceTenant(tenantId) || target !== workspaceChunkIndexName(tenantId) ||
        (source !== target && source !== workspaceChunkIndexName(tenantId, "legacy"))) {
        throw new ChunkIndexMigrationError("Workspace assignment mismatch", 2)
      }
    } else if (tenantId || [source, target].some(name => /^kefu-rag-chunks-[a-f0-9]{12}(?:-|$)/.test(name))) {
      throw new ChunkIndexMigrationError("Invalid business assignment", 2)
    }
  }
  if (manifest.entries.filter(e => e.role === "business").length > 1) {
    throw new ChunkIndexMigrationError("Multiple shared indexes", 2)
  }
  if (manifest.phase === "frozen" && (manifest.entries.some(e => e.originalWriteBlock !== false ||
    !e.sourceLocked || !e.manifestSha256 || !e.sourceMappingSha256 || e.sourceCount === undefined) ||
    manifest.groupSha256 !== groupDigest(manifest))) {
    throw new ChunkIndexMigrationError("Incomplete or modified freeze receipt", 2)
  }
  return manifest
}

function groupDigest({ runId, clusterUUID, entries }: MigrationManifest): string {
  return digest({ runId, clusterUUID, entries })
}

export interface ChunkIndexMigrationOptions {
  node: string
  source: PhysicalChunkIndex
  target: PhysicalChunkIndex
  embeddingDimensions: number
  configuredIndex: PhysicalChunkIndex
  apply?: boolean
  manifest?: MigrationManifest
  checkpoint?: Checkpoint
}

export function validateOptions(options: ChunkIndexMigrationOptions): void {
  validateNode(options.node)
  const { source, target, embeddingDimensions, manifest } = options
  physical(source)
  physical(target)
  if (source === target || !Number.isSafeInteger(embeddingDimensions) || embeddingDimensions <= 0) {
    throw new ChunkIndexMigrationError("Expected different indexes and positive dimensions", 2)
  }
  if (manifest) {
    if (!manifest.entries.some(e => e.source === source && e.target === target && e.embeddingDimensions === embeddingDimensions)
      || (options.apply && manifest.phase !== "frozen")) {
      throw new ChunkIndexMigrationError("Request does not match manifest or needs frozen receipt", 2)
    }
  } else if (source !== options.configuredIndex || parseWorkspaceChunkIndex(source) || parseWorkspaceChunkIndex(target)) {
    throw new ChunkIndexMigrationError("Only the configured business source can run without a manifest", 2)
  }
}

export function safeMigrationDiagnostic(error: unknown, context: Record<string, unknown> = {}) {
  const uncertain = context.sourceLocked === null || context.targetLocked === null ||
    context.taskPending === true || context.phase === "freezing"
  const exit = uncertain ? 4 : error instanceof ChunkIndexMigrationError ? error.exit : 3
  return {
    phase: "failed", exit, code: exit === 4 ? "CHECK_LOCKS_AND_TASKS" : exit === 2 ? "INVALID_INPUT" : "MIGRATION_FAILED",
    message: error instanceof ChunkIndexMigrationError ? error.message : "Operation failed. Inspect cluster and report state.",
    action: "preserve_locks_and_inspect", lastPhase: context.phase,
  }
}

export function classifyChunkIndices(names: readonly string[], configuredIndex: string, tenantIds: readonly string[]) {
  const known = new Set(tenantIds.filter(isWorkspaceTenant).flatMap(t =>
    [workspaceChunkIndexName(t, "legacy"), workspaceChunkIndexName(t)] as string[]))
  const roles = new Map<string, "business" | "private" | "eval" | "unknown">()
  for (const index of new Set([configuredIndex, ...known, ...names])) {
    roles.set(index, index.startsWith(EVAL_PREFIX) ? "eval" : known.has(index) ? "private"
      : index === configuredIndex && !parseWorkspaceChunkIndex(index) ? "business" : "unknown")
  }
  return { configured: configuredIndex, roles }
}

async function concrete(client: Client, index: string) {
  const state = (await client.indices.get({ index, expand_wildcards: "open" }))[index]
  const settings = state?.settings?.index
  if (!settings?.uuid || !state.mappings || state.data_stream || String(settings.hidden) === "true") {
    throw new ChunkIndexMigrationError("Expected concrete open index with UUID")
  }
  return { settings, mapping: state.mappings, uuid: settings.uuid, locked: String(settings.blocks?.write) === "true" }
}

export async function discoverChunkIndices(client: Client, candidates: ReturnType<typeof classifyChunkIndices>, manifest?: MigrationManifest) {
  const result: Record<"business" | "private" | "eval" | "unknown", object[]> = {
    business: [], private: [], eval: [], unknown: [],
  }
  const roles = new Map(candidates.roles)
  for (const e of manifest?.entries ?? []) {
    roles.set(e.source, e.role)
    roles.set(e.target, e.role)
  }
  for (const [index, role] of roles) {
    const row = manifest?.entries.find(e => e.source === index || e.target === index)
    const pair = { index, role, source: row?.source, target: row?.target }
    if (!await client.indices.exists({ index })) {
      result[role].push({ ...pair, exists: false, state: "missing", action: "review" })
      continue
    }
    const { mapping, uuid, locked } = await concrete(client, index)
    const dims = (mapping.properties?.embedding as estypes.MappingDenseVectorProperty)?.dims
    const check = role !== "unknown" && role !== "eval" && typeof dims === "number"
      ? await inspectChunkIndex(client, physical(index), row?.embeddingDimensions ?? dims) : undefined
    const both = row && row.source !== row.target &&
      await client.indices.exists({ index: index === row.source ? row.target : row.source })
    const state = role === "eval" || role === "unknown" ? role
      : !check || (index === row?.source && uuid !== row.sourceUUID) ? "conflict"
      : both ? "both" : check.conflicts.length || check.missingAdditiveFields.length
        ? check.found || parseWorkspaceChunkIndex(index)?.generation === "cjk1" ? "conflict" : "legacy" : "current"
    result[role].push({ ...pair, exists: true, uuid, locked, dims, state, found: mapping._meta?.chunkSchemaVersion ?? null,
      conflicts: check?.conflicts, missing: check?.missingAdditiveFields,
      action: locked ? "preserve_lock" : state === "current" ? "verify" : state === "legacy" ? "preview" : "review" })
  }
  return { configured: candidates.configured, ...result }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

function valuesAt(value: unknown, path: string[]): number[] {
  if (Array.isArray(value)) return value.flatMap(item => valuesAt(item, path))
  if (!path.length) {
    if (typeof value === "number" && Number.isFinite(value)) return [value]
    if (value === undefined || value === null) return []
    throw new ChunkIndexMigrationError("Fractional metadata contains a non-numeric value")
  }
  return value && typeof value === "object"
    ? valuesAt((value as Record<string, unknown>)[path[0]], path.slice(1)) : []
}

function correctedMapping(source: estypes.MappingTypeMapping): estypes.MappingTypeMapping {
  const mapping = structuredClone(source)
  mapping.properties ??= {}
  for (const field of FLOAT_PATHS) {
    let properties = mapping.properties
    const parts = field.split(".")
    for (const part of parts.slice(0, -1)) {
      const existing = properties[part] as estypes.MappingObjectProperty | undefined
      if (existing?.type && existing.type !== "object" && existing.type !== "nested") {
        throw new ChunkIndexMigrationError(`Cannot repair incompatible metadata container ${part}`)
      }
      const node: estypes.MappingObjectProperty = existing ?? { type: "object", properties: {} }
      node.properties ??= {}
      properties[part] = node
      properties = node.properties
    }
    properties[parts.at(-1)!] = { type: "float" }
  }
  const metadata = mapping.properties.metadata as estypes.MappingObjectProperty
  metadata.properties!.title = CHUNK_TEXT_FIELDS.title
  mapping.properties.content = CHUNK_TEXT_FIELDS.content
  Object.assign(mapping.properties, CHUNK_KEYWORD_PROPERTIES)
  mapping._meta = { ...mapping._meta, ...CHUNK_INDEX_META }
  return mapping
}

interface ManifestRow { hash: string; routing?: string }
async function manifest(client: Client, index: string, dimensions: number, verifyFloats: boolean, tenantId?: string) {
  const rows = new Map<string, ManifestRow>()
  let fractionalValues = 0
  const pit = await client.openPointInTime({ index, keep_alive: "1m" })
  let pitId = pit.id
  let after: estypes.SortResults | undefined
  try {
    if (pit._shards?.failed) throw new ChunkIndexMigrationError("Incomplete PIT")
    for (;;) {
      const response = await client.search<Record<string, unknown>>({
        pit: { id: pitId, keep_alive: "1m" }, size: 200,
        sort: ["_shard_doc"], search_after: after,
        // The source vector is required below; an excluded vector stops copying.
        _source: true,
        stored_fields: ["_routing"],
        ...(verifyFloats ? { docvalue_fields: [...FLOAT_PATHS] } : {}),
      })
      pitId = response.pit_id ?? pitId
      if (response.timed_out || response._shards.failed) throw new ChunkIndexMigrationError("Incomplete scan")
      const hits = response.hits.hits
      if (!hits.length) break
      for (const hit of hits) {
        const source = hit._source
        if (!source || !hit._id) throw new ChunkIndexMigrationError(`Missing stored source or ID in ${index}`)
        if (tenantId && source.tenantId !== tenantId) throw new ChunkIndexMigrationError("Unexpected workspace owner")
        const embedding = source.embedding
        const unembeddedParent = source.kind === "parent" && embedding === undefined
        if (!unembeddedParent && (!Array.isArray(embedding) || embedding.length !== dimensions
          || embedding.some(n => typeof n !== "number" || !Number.isFinite(n)))) {
          throw new ChunkIndexMigrationError(`Incomplete source vector in ${index}`)
        }
        if (rows.has(hit._id)) throw new ChunkIndexMigrationError(`Duplicate ID during scan of ${index}`)
        rows.set(hit._id, { hash: digest(source), routing: hit._routing })
        for (const path of FLOAT_PATHS) {
          const values = valuesAt(source, path.split("."))
          fractionalValues += values.filter(n => !Number.isInteger(n)).length
          if (verifyFloats) {
            const expected = [...new Set(values.map(Math.fround))].sort((a, b) => a - b)
            const actual = [...new Set((hit.fields?.[path] ?? []) as number[])].sort((a, b) => a - b)
            if (canonical(actual) !== canonical(expected)) {
              throw new ChunkIndexMigrationError(`Float docvalues differ at ${index}/${path}`)
            }
          }
        }
      }
      after = hits.at(-1)!.sort
      if (!after) throw new ChunkIndexMigrationError(`Missing pagination cursor in ${index}`)
    }
  } finally {
    await client.closePointInTime({ id: pitId })
  }
  return { rows, fractionalValues }
}

function fingerprint(scan: Awaited<ReturnType<typeof manifest>>) {
  return digest([...scan.rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

async function checkIdentity(client: Client, group: MigrationManifest) {
  if ((await client.info()).cluster_uuid !== group.clusterUUID) throw new ChunkIndexMigrationError("Cluster UUID mismatch")
  for (const e of group.entries) {
    const state = await concrete(client, e.source)
    if (state.uuid !== e.sourceUUID) throw new ChunkIndexMigrationError("Source UUID mismatch")
    if (state.locked !== (group.phase === "frozen")) throw new ChunkIndexMigrationError("Unexpected source lock. Preserve lock")
    if (group.phase === "frozen" && digest(state.mapping) !== e.sourceMappingSha256) {
      throw new ChunkIndexMigrationError("Frozen mapping changed")
    }
    if (group.phase === "input" && e.source !== e.target && await client.indices.exists({ index: e.target })) {
      throw new ChunkIndexMigrationError("Target already exists. Refusing takeover")
    }
  }
}

async function barrier(client: Client, index: string, uuid: string) {
  const result = await client.indices.addBlock({ index, block: "write" })
  const ref = await client.indices.refresh({ index })
  const state = await concrete(client, index)
  if (!result.acknowledged || !result.shards_acknowledged || ref._shards?.failed !== 0 || !state.locked || state.uuid !== uuid) {
    throw new ChunkIndexMigrationError("Unconfirmed write barrier", 4)
  }
}

async function preflight(client: Client, row: Entry) {
  const { source, embeddingDimensions } = row
  const { mapping, settings: original, uuid } = await concrete(client, source)
  const settings = structuredClone(original)
  const vector = mapping.properties?.embedding as estypes.MappingDenseVectorProperty
  if (uuid !== row.sourceUUID || vector?.type !== "dense_vector" || vector.dims !== embeddingDimensions ||
    vector.index === false || (vector.similarity && vector.similarity !== "cosine")) {
    throw new ChunkIndexMigrationError("Source UUID or embedding mismatch")
  }
  if (String(settings.blocks?.read_only) === "true" || String(settings.blocks?.read_only_allow_delete) === "true") {
    throw new ChunkIndexMigrationError("Source is read-only. Preserve existing blocks")
  }
  if (mapping._source?.includes?.length || mapping._source?.excludes?.length) {
    throw new ChunkIndexMigrationError("Filtered source cannot guarantee complete copy")
  }
  const sourceMode = (settings.mapping as { source?: { mode?: string } } | undefined)?.source?.mode
  if (mapping._source?.enabled === false || mapping._source?.mode === "synthetic" || (sourceMode && sourceMode !== "stored")) {
    throw new ChunkIndexMigrationError("Migration requires stored original _source")
  }
  const stats = await client.indices.stats({ index: source, metric: "store" })
  const sourceBytes = stats._all.total?.store?.size_in_bytes
  if (typeof sourceBytes !== "number" || stats._shards.failed) throw new ChunkIndexMigrationError("Source size unavailable")
  if (row.source !== row.target) {
    const disks = await client.cat.allocation({ format: "json", bytes: "b" })
    const available = disks.filter(r => r.node !== "UNASSIGNED").map(r => Number(r["disk.avail"]))
    if (!available.length || available.some(n => !Number.isFinite(n) || n <= 0 || n < sourceBytes * 2)) {
      throw new ChunkIndexMigrationError("Insufficient verified disk space")
    }
  }
  for (const k of ["uuid", "creation_date", "version", "provided_name", "resize", "history", "blocks", "verified_read_only"]) {
    Reflect.deleteProperty(settings, k)
  }
  const analysis = settings.analysis
  settings.analysis = {
    ...analysis,
    tokenizer: { ...analysis?.tokenizer, ...CHUNK_ANALYSIS_SETTINGS.tokenizer },
    analyzer: { ...analysis?.analyzer, ...CHUNK_ANALYSIS_SETTINGS.analyzer },
  }
  return { settings, mappings: correctedMapping(mapping), sourceBytes, sourceMappingSha256: digest(mapping) }
}

async function checkSchema(client: Client, index: PhysicalChunkIndex, dimensions: number) {
  const state = await inspectChunkIndex(client, index, dimensions)
  if (state.conflicts.length || state.missingAdditiveFields.length) {
    throw new ChunkIndexMigrationError("Target schema mismatch at " + index + " " +
      [...state.conflicts, ...state.missingAdditiveFields].join(", "))
  }
  return state
}

export async function freezeChunkSources(client: Client, input: MigrationManifest, save?: Checkpoint) {
  const group = structuredClone(input)
  if (group.phase !== "input" || group.reports.length) throw new ChunkIndexMigrationError("Expected fresh input", 2)
  await checkIdentity(client, group)
  for (const row of group.entries) {
    await preflight(client, row)
    if (row.source === row.target) await checkSchema(client, row.source, row.embeddingDimensions)
  }
  for (const row of group.entries) {
    row.originalWriteBlock = false
    row.sourceLocked = null
    save?.({ ...group, phase: "freezing", source: row.source, sourceLocked: null })
    await barrier(client, row.source, row.sourceUUID)
    row.sourceLocked = true
    save?.({ ...group, phase: "freezing", source: row.source, sourceLocked: true })
    const scan = await manifest(client, row.source, row.embeddingDimensions, false, row.tenantId)
    row.sourceCount = scan.rows.size
    row.manifestSha256 = fingerprint(scan)
    row.sourceMappingSha256 = digest((await concrete(client, row.source)).mapping)
  }
  group.phase = "frozen"
  group.groupSha256 = groupDigest(group)
  await checkIdentity(client, group)
  save?.(group)
  return group
}

async function probe(client: Client, index: string, rows: Map<string, ManifestRow>) {
  const ids = [...rows.keys()].sort()
  const docs = Array.from({ length: Math.min(16, ids.length) }, (_, i) => {
    const _id = ids[Math.floor(i * ids.length / Math.min(16, ids.length))]
    return { _id, routing: rows.get(_id)?.routing }
  })
  const stats = { sampledDocs: 0, fieldsChecked: 0, emptyText: 0, noTokens: 0, searches: 0 }
  if (!docs.length) return stats
  const result = await client.mget<{ content?: string; metadata?: { title?: string } }>({
    index, docs, _source: ["content", "metadata.title"],
  })
  if (result.docs.length !== docs.length) throw new ChunkIndexMigrationError("Incomplete sample")
  for (const [i, doc] of result.docs.entries()) {
    const { _id: id, routing } = docs[i]
    if (!("found" in doc) || !doc.found || !doc._source || doc._id !== id) throw new ChunkIndexMigrationError("Missing routed sample")
    const fields = Object.values(CHUNK_TEXT_FIELD_PATHS)
    // This client serializes termvectors.routing into the body. ES 9.0 selects
    // the shard from the URL, so put routing explicitly in the query string.
    const vectors = await client.transport.request<estypes.TermvectorsResponse>({
      method: "POST", path: "/" + encodeURIComponent(index) + "/_termvectors/" + encodeURIComponent(id),
      querystring: { routing }, body: { fields, field_statistics: false, term_statistics: false },
    })
    if (!vectors.found) throw new ChunkIndexMigrationError("Missing routed term vectors")
    stats.sampledDocs++
    for (const field of fields) {
      const text = field.startsWith("metadata.") ? doc._source.metadata?.title : doc._source.content
      if (!text) { stats.emptyText++; continue }
      const analyzed = await client.indices.analyze({ index, field, text })
      const tokens = [...new Set(analyzed.tokens?.map(t => t.token))].sort()
      const terms = Object.keys(vectors.term_vectors?.[field]?.terms ?? {}).sort()
      if (canonical(tokens) !== canonical(terms)) throw new ChunkIndexMigrationError("Term vector mismatch")
      stats.fieldsChecked++
      if (!tokens.length) { stats.noTokens++; continue }
      // Generated term vectors alone cannot prove postings exist.
      const token = tokens.find(t => /\p{Script=Han}/u.test(t)) ?? tokens[0]
      const matches = await client.search({ index, routing, size: 1, _source: false, query: {
        bool: { filter: [{ ids: { values: [id] } }, { term: { [field]: token } }] },
      } })
      if (matches.timed_out || matches._shards.failed || matches.hits.hits[0]?._id !== id) {
        throw new ChunkIndexMigrationError("Missing sampled posting")
      }
      stats.searches++
    }
  }
  return stats
}

async function frozenScan(client: Client, row: Entry) {
  const state = await concrete(client, row.source)
  if (!state.locked || state.uuid !== row.sourceUUID || digest(state.mapping) !== row.sourceMappingSha256) {
    throw new ChunkIndexMigrationError("Source UUID, mapping or lock changed")
  }
  const before = await manifest(client, row.source, row.embeddingDimensions, false, row.tenantId)
  if (row.manifestSha256 !== fingerprint(before) || row.sourceCount !== before.rows.size) {
    throw new ChunkIndexMigrationError("Frozen source content changed")
  }
  return before
}

function proofFor(group: MigrationManifest, row: Entry) {
  const proof = group.reports.find(r => r.source === row.source)
  if (proof && (proof.groupSha256 !== group.groupSha256 || proof.runId !== group.runId ||
    proof.clusterUUID !== group.clusterUUID || proof.manifestSha256 !== row.manifestSha256 ||
    digest(identity.parse(proof)) !== digest(identity.parse(row)))) {
    throw new ChunkIndexMigrationError("Verification receipt does not match frozen entry")
  }
  return proof
}

async function verifyPair(client: Client, row: Entry, targetUUID: string, proof?: Proof) {
  const { target, embeddingDimensions } = row
  const state = await checkSchema(client, target, embeddingDimensions)
  if (!state.locked || state.uuid !== targetUUID) throw new ChunkIndexMigrationError("Target UUID or lock mismatch")
  const mappingSha256 = digest((await concrete(client, target)).mapping)
  if (proof && proof.mappingSha256 !== mappingSha256) throw new ChunkIndexMigrationError("Target mapping changed")
  const before = await frozenScan(client, row)
  const after = await manifest(client, target, embeddingDimensions, true, row.tenantId)
  if (after.rows.size !== before.rows.size || fingerprint(after) !== row.manifestSha256) {
    throw new ChunkIndexMigrationError("Content, routing, ID or vector mismatch")
  }
  const invertedProbe = await probe(client, target, before.rows)
  await confirmTarget(client, target, targetUUID, mappingSha256)
  return { targetUUID, mappingSha256, targetCount: after.rows.size, fractionalValues: after.fractionalValues, invertedProbe }
}

async function confirmTarget(client: Client, index: string, uuid: string, mappingSha256: string) {
  const state = await concrete(client, index)
  if (!state.locked || state.uuid !== uuid || digest(state.mapping) !== mappingSha256) {
    throw new ChunkIndexMigrationError("Target lock, identity or mapping changed during verification")
  }
}

export async function verifyChunkTargets(client: Client, group: MigrationManifest, save?: Checkpoint) {
  const copies = group.entries.filter(e => e.source !== e.target)
  if (group.phase !== "frozen" || group.reports.length !== copies.length || copies.some(e => !proofFor(group, e))) {
    throw new ChunkIndexMigrationError("Incomplete group verification receipts")
  }
  await checkIdentity(client, group)
  const checks = []
  for (const row of group.entries) {
    const proof = proofFor(group, row)
    save?.({ ...group, phase: "verifying", source: row.source, target: row.target, checks })
    checks.push({ ...row, ...await verifyPair(client, row, proof?.targetUUID ?? row.sourceUUID, proof) })
  }
  await checkIdentity(client, group)
  for (const row of checks) await confirmTarget(client, row.target, row.targetUUID, row.mappingSha256)
  return { ...group, phase: "verified", checks, rollback: "before_new_writes_only" }
}

export async function migrateChunkIndex(client: Client, options: ChunkIndexMigrationOptions) {
  validateOptions(options)
  const { source, target, embeddingDimensions, checkpoint: save } = options
  const clusterUUID = (await client.info()).cluster_uuid
  const runId = options.manifest?.runId ?? randomUUID()
  const state = await concrete(client, source)
  const input = options.manifest ?? parseManifest({ runId, clusterUUID, entries: [
    { source, target, role: "business", sourceUUID: state.uuid, embeddingDimensions },
  ] })
  const entry = input.entries.find(e => e.source === source)!
  if (clusterUUID !== input.clusterUUID || state.uuid !== entry.sourceUUID) throw new ChunkIndexMigrationError("UUID mismatch")
  const base = { ...entry, runId, clusterUUID, sourceLocked: state.locked, originalWriteBlock: state.locked,
    schema: CHUNK_SCHEMA_VERSION, rollback: "before_new_writes_only" }
  save?.({ ...base, phase: "preflight" })
  const exists = await client.indices.exists({ index: target })
  const proof = proofFor(input, entry)
  if (exists) {
    const targetState = await concrete(client, target)
    save?.({ ...base, phase: "preflight", targetUUID: targetState.uuid, targetLocked: targetState.locked })
    if (!proof) throw new ChunkIndexMigrationError("Target exists without verification receipt")
  } else if (proof) throw new ChunkIndexMigrationError("Verified target missing")
  if (!options.apply) {
    const { sourceBytes, sourceMappingSha256 } = await preflight(client, entry)
    const scan = await manifest(client, source, embeddingDimensions, false, entry.tenantId)
    return { ...base, phase: "preview", sourceBytes, sourceMappingSha256, sourceCount: scan.rows.size,
      manifestSha256: fingerprint(scan), action: state.locked ? "preserve_lock" : "freeze_before_copy" }
  }
  const group = options.manifest ?? await freezeChunkSources(client, input, save)
  await checkIdentity(client, group)
  const row = group.entries.find(e => e.source === source)!
  const report = { ...base, ...row, groupSha256: group.groupSha256, sourceLocked: true, originalWriteBlock: false,
    receipt: group, requestId: "chunk-" + randomUUID() }
  if (proof) {
    save?.({ ...report, phase: "verifying", targetUUID: proof.targetUUID })
    const checks = await verifyPair(client, row, proof.targetUUID, proof)
    await checkIdentity(client, group)
    return { ...report, ...checks, phase: "already_verified", targetLocked: true }
  }
  const { settings, mappings, sourceBytes } = await preflight(client, row)
  await frozenScan(client, row)
  save?.({ ...report, phase: "creating", targetLocked: null })
  const created = await client.indices.create({ index: target, settings, mappings })
  if (!created.acknowledged) throw new ChunkIndexMigrationError("Target creation unconfirmed", 4)
  const targetState = await concrete(client, target)
  const copy = { ...report, sourceBytes, targetUUID: targetState.uuid, targetLocked: targetState.locked }
  save?.({ ...copy, phase: "created" })
  if (targetState.locked) throw new ChunkIndexMigrationError("Target unexpectedly locked")
  await checkSchema(client, target, embeddingDimensions)
  save?.({ ...copy, phase: "copying", taskPending: true })
  const result = await client.reindex({
    source: { index: source }, dest: { index: target, op_type: "create" },
    wait_for_completion: true, refresh: true,
  }, { requestTimeout: 120_000, maxRetries: 0, opaqueId: report.requestId })
  save?.({ ...copy, phase: "locking_target", taskPending: false, targetLocked: null })
  await barrier(client, target, copy.targetUUID)
  save?.({ ...copy, phase: "verifying", targetLocked: true })
  if (result.timed_out || result.failures?.length || result.version_conflicts ||
    result.total !== row.sourceCount || result.created !== row.sourceCount) {
    throw new ChunkIndexMigrationError("Reindex failed or did not copy every frozen document")
  }
  const checks = await verifyPair(client, row, copy.targetUUID)
  await checkIdentity(client, group)
  return { ...copy, ...checks, phase: "verified", targetLocked: true }
}

export type ChunkIndexMigrationReport = Awaited<ReturnType<typeof migrateChunkIndex>>
