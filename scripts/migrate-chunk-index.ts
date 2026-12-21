import "dotenv/config"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Client } from "@elastic/elasticsearch"
import { resolveChunkIndexName } from "../src/config"
import {
  ChunkIndexMigrationError, classifyChunkIndices, discoverChunkIndices, freezeChunkSources, migrateChunkIndex,
  parseManifest, physical, safeMigrationDiagnostic, validateNode, validateOptions, verifyChunkTargets,
} from "../src/ingestion/storage/chunk_index_migration"

function invalid(): never {
  throw new ChunkIndexMigrationError("Invalid arguments, manifest, or report path", 2)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const modes = ["--apply", "--discover", "--freeze", "--verify"]
  const values = new Map<string, string>()
  let mode = "preview"
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (modes.includes(flag)) {
      if (mode !== "preview") invalid()
      mode = flag.slice(2)
      continue
    }
    if (!["--source", "--target", "--dimensions", "--manifest", "--report"].includes(flag) || values.has(flag)) invalid()
    const value = args[++i]
    if (!value?.trim() || value.startsWith("--")) invalid()
    values.set(flag, value)
  }
  const path = resolve(values.get("--report") ?? invalid())
  const start = Date.now()
  let last: Record<string, unknown> = { phase: "input" }
  function checkpoint(state: object) {
    last = { ...state, timestamp: new Date().toISOString(), elapsedMs: Date.now() - start }
    // Reserve the final path once and replace it only with complete snapshots.
    const temp = path + ".tmp"
    try {
      writeFileSync(temp, JSON.stringify(last, null, 2), { flag: "wx" })
      renameSync(temp, path)
    } catch { throw new ChunkIndexMigrationError("Report write failed. Inspect locks and tasks", 4) }
  }
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(last), { flag: "wx" })
  } catch { invalid() }
  let client: Client | undefined
  try {
    const node = process.env.ES_NODE || "http://localhost:9200"
    validateNode(node)
    const configuredIndex = resolveChunkIndexName(process.env.ES_CHUNK_INDEX)
    const file = values.get("--manifest")
    let manifest
    if (file) {
      try { manifest = parseManifest(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""))) }
      catch { invalid() }
    }
    if (mode !== "discover" && manifest?.entries.some(e =>
      e.role === "business" && e.source !== configuredIndex)) invalid()
    const single = mode === "preview" || mode === "apply"
    if (!single && ["--source", "--target", "--dimensions"].some(k => values.has(k))) invalid()
    if ((mode === "freeze" && manifest?.phase !== "input") || (mode === "verify" && manifest?.phase !== "frozen")) invalid()
    const dims = values.get("--dimensions") ?? process.env.EMBEDDING_DIMENSIONS ?? "1536"
    if (single && !/^[1-9]\d*$/.test(dims)) invalid()
    const options = single ? {
      node, source: physical(values.get("--source") ?? invalid()), target: physical(values.get("--target") ?? invalid()),
      apply: mode === "apply", configuredIndex, embeddingDimensions: Number(dims), manifest, checkpoint,
    } : undefined
    if (options) validateOptions(options)
    const apiKey = process.env.ES_API_KEY
    client = new Client({ node, maxRetries: 0, ...(apiKey ? { auth: { apiKey } } : {}) })
    const { cluster_uuid: clusterUUID } = await client.info()
    if ((manifest && manifest.clusterUUID !== clusterUUID) ||
        (process.env.ES_MIGRATION_CLUSTER_UUID && process.env.ES_MIGRATION_CLUSTER_UUID !== clusterUUID)) {
      throw new ChunkIndexMigrationError("Expected cluster UUID mismatch")
    }
    checkpoint({ phase: "connected", clusterUUID, runId: manifest?.runId })
    if (options) checkpoint(await migrateChunkIndex(client, options))
    else if (mode === "discover") {
      const resolved = await client.indices.resolveIndex({ name: "*", expand_wildcards: ["open", "closed"] })
      const candidates = classifyChunkIndices(resolved.indices.filter(i => !i.data_stream && i.attributes.includes("open"))
        .map(i => i.name), configuredIndex, manifest?.entries.flatMap(e => e.tenantId ? [e.tenantId] : []) ?? [])
      const inventory = await discoverChunkIndices(client, candidates, manifest)
      checkpoint({ ...manifest, phase: "discovered", clusterUUID, ...inventory,
        excluded: [...resolved.aliases, ...resolved.data_streams, ...resolved.indices.filter(i =>
          i.data_stream || !i.attributes.includes("open"))].map(i => i.name) })
    } else if (manifest) {
      checkpoint(mode === "freeze" ? await freezeChunkSources(client, manifest, checkpoint)
        : await verifyChunkTargets(client, manifest, checkpoint))
    } else invalid()
    console.log(JSON.stringify(last))
  } catch (error) {
    const failure = safeMigrationDiagnostic(error, last)
    checkpoint({ ...last, ...failure })
    console.error(JSON.stringify(failure))
    process.exitCode = failure.exit
  } finally {
    await client?.close()
  }
}

void main().catch(error => {
  const failure = safeMigrationDiagnostic(error)
  console.error(JSON.stringify(failure))
  process.exitCode = failure.exit
})
