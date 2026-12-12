import { ROOT_CONTEXT } from "@opentelemetry/api"
import { SeverityNumber, type LogAttributes, type Logger as OtelLogger } from "@opentelemetry/api-logs"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { ExportResultCode } from "@opentelemetry/core"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordExporter } from "@opentelemetry/sdk-logs"
import { LogCounters } from "./logger"
import type { LogDestination } from "./sink"

export type LogStream = "system" | "agent"

export type OtelLogsConfig =
  | { enabled: false; warning?: string }
  | {
      enabled: true
      endpoint: string
      headers: Record<string, string>
      serviceName: string
      environment: string
    }

export type OtelLogExporter = LogRecordExporter

export function resolveOtelLogsConfig(env: NodeJS.ProcessEnv): OtelLogsConfig {
  const enabled = (env.OTEL_LOGS_ENABLED ?? "").trim().toLowerCase()
  if (enabled !== "1" && enabled !== "true") return { enabled: false }

  const endpoint = (env.OTEL_LOGS_ENDPOINT ?? "").trim()
  const url = URL.parse(endpoint)
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return { enabled: false, warning: "OTEL_LOGS_ENDPOINT must be an http or https URL" }
  }

  const rawHeaders = (env.OTEL_LOGS_HEADERS ?? "").trim()
  const headers: Record<string, string> = {}
  if (rawHeaders) {
    for (const pair of rawHeaders.split(",")) {
      const [name = "", ...value] = pair.trim().split("=")
      if (!name.trim() || value.length === 0) {
        return { enabled: false, warning: "OTEL_LOGS_HEADERS must be comma-separated key=value pairs" }
      }
      headers[name.trim()] = value.join("=").trim()
    }
  }

  return {
    enabled: true,
    endpoint,
    headers,
    serviceName: (env.OTEL_SERVICE_NAME ?? "").trim() || "kefu-rag",
    environment: env.NODE_ENV ?? "development",
  }
}

export interface OtelLogsOptions {
  /** Shutdown flush budget, and the longest one export may take (default 2000 ms). */
  closeTimeoutMs?: number
  exporter?: OtelLogExporter
  /** Test seam: the first failed export. The default writes one line to stderr. */
  onFirstFailure?: (records: number, reason: string) => void
}

type JsonLine = LogAttributes & { level: string; time: string; event: string }

const SEVERITY_NUMBER: Partial<Record<string, SeverityNumber>> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
}

const LOKI_KEY = /^[A-Za-z0-9_.-]+$/
const MAX_LOKI_ENTRIES = 100
const UNCOUNTED = { left: Infinity }

/**
 * True when Loki accepts every entry under `value` as structured metadata.
 * Loki 3.7.11 rejects the WHOLE export batch (HTTP 400) when one record has:
 *  - more than ~122 entries, because it flattens nested objects,
 *  - a key without a single ASCII character (a pure CJK key),
 *  - a number beyond +/-2^53 (for example 1e21), inside arrays too.
 * An array is one entry, but its elements still travel typed through OTLP.
 */
function lokiSafe(value: unknown, entriesLeft: { left: number }): boolean {
  if (typeof value === "number" && !(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
    return false
  }
  if (value === null || typeof value !== "object") {
    entriesLeft.left -= 1
    return entriesLeft.left >= 0
  }
  if (Array.isArray(value)) {
    entriesLeft.left -= 1
    return entriesLeft.left >= 0 && value.every((item) => lokiSafe(item, UNCOUNTED))
  }
  return Object.entries(value).every(
    ([key, nested]) => LOKI_KEY.test(key) && lokiSafe(nested, entriesLeft),
  )
}

/**
 * One word for the failure line. Never the error message: it can carry the
 * endpoint address. A refused connection names its errno and an HTTP error its
 * status; a request that outlived the exporter timeout has no code.
 */
function failureReason(error: Error | undefined): string {
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === "string" || typeof code === "number") return String(code)
  return error?.message === "Request timed out" ? "timed out" : "unknown error"
}

export class OtelLogDestination implements LogDestination {
  private readonly stream: LogStream
  private readonly logger: OtelLogger

  constructor(stream: LogStream, logger: OtelLogger) {
    this.stream = stream
    this.logger = logger
  }

  /** Takes one pino JSON line. Always `true`: the SDK queue is bounded by itself. */
  write(line: string): boolean {
    const record = JSON.parse(line) as JsonLine
    const { level, time, event, ...fields } = record
    let body = event
    let attributes: LogAttributes = { ...fields, log_stream: this.stream }
    if (!lokiSafe(attributes, { left: MAX_LOKI_ENTRIES })) {
      body = JSON.stringify(record)
      attributes = { log_stream: this.stream }
      for (const key of ["requestId", "request_id", "traceId", "trace_id", "spanId", "span_id"]) {
        // A string only: a numeric id can be the number that Loki rejects.
        if (typeof fields[key] === "string") attributes[key] = fields[key]
      }
    }
    this.logger.emit({
      severityNumber: SEVERITY_NUMBER[level] ?? SeverityNumber.UNSPECIFIED,
      severityText: level.toUpperCase(),
      timestamp: new Date(time),
      body,
      attributes,
      // ROOT_CONTEXT, not the omitted option: the SDK falls back to the active
      // context, so the span of the current request would add a second trace id.
      context: ROOT_CONTEXT,
    })
    return true
  }
}

export class OtelLogs {
  private readonly logger: OtelLogger
  private readonly provider: LoggerProvider
  private readonly counters = new Map<LogStream, LogCounters>()
  private readonly closeTimeoutMs: number
  private closePromise: Promise<void> | undefined
  private failed = false

  constructor(config: Extract<OtelLogsConfig, { enabled: true }>, options: OtelLogsOptions = {}) {
    // The exporter retries a refused or timed-out request with backoff until
    // its own timeout. That timeout is the shutdown budget as well, so a batch
    // Loki refuses is counted as failed before `close()` gives up on it.
    this.closeTimeoutMs = Math.max(options.closeTimeoutMs ?? 2000, 1)
    const exporter: LogRecordExporter =
      options.exporter ??
      new OTLPLogExporter({ url: config.endpoint, headers: config.headers, timeoutMillis: this.closeTimeoutMs })
    const report =
      options.onFirstFailure ??
      ((records: number, reason: string) =>
        process.stderr.write(
          `[otel-logs] export failed (${reason}); dropped records: ${records}. Later failures are not reported.\n`,
        ))
    this.provider = new LoggerProvider({
      resource: resourceFromAttributes({
        "service.name": config.serviceName,
        "deployment.environment": config.environment,
      }),
      processors: [
        new BatchLogRecordProcessor({
          // The SDK never hands an export error to the caller, so a failed batch
          // is counted here, per record, on the stream that produced the record.
          exporter: {
            export: (records, callback) =>
              exporter.export(records, (result) => {
                if (result.code !== ExportResultCode.SUCCESS) {
                  for (const record of records) {
                    const counters = this.counters.get(record.attributes.log_stream as LogStream)
                    if (counters) counters.writeErrors += 1
                  }
                  if (!this.failed) {
                    this.failed = true
                    report(records.length, failureReason(result.error))
                  }
                }
                callback(result)
              }),
            shutdown: () => exporter.shutdown(),
            forceFlush: () => exporter.forceFlush(),
          },
          maxQueueSize: 2048,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 1000,
          exportTimeoutMillis: this.closeTimeoutMs,
        }),
      ],
    })
    this.logger = this.provider.getLogger("kefu-rag")
  }

  destination(stream: LogStream, counters: LogCounters): OtelLogDestination {
    this.counters.set(stream, counters)
    return new OtelLogDestination(stream, this.logger)
  }

  flush(): Promise<void> {
    return this.provider.forceFlush().catch(() => undefined)
  }

  /** Flushes the pending records within the budget. Memoized; never rejects. */
  close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    this.closePromise ??= Promise.race([
      this.provider
        .shutdown()
        .finally(() => clearTimeout(timer))
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          for (const counters of this.counters.values()) counters.closeTimedOut = true
          resolve()
        }, this.closeTimeoutMs)
        timer.unref()
      }),
    ])
    return this.closePromise
  }
}
