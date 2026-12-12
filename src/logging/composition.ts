import { LogCounters, SilentLogger, parseLogLevel, type Logger, type LogLevelSetting } from "./logger"
import { createPinoLogger, type LogFormat } from "./pino_logger"
import { BackpressureSink, type LogDestination, type LogSink } from "./sink"
import { RotatingFileDestination, resolveLogDir } from "./file_destination"
import { TeeLogger } from "./tee_logger"
import { OtelLogs, resolveOtelLogsConfig, type LogStream, type OtelLogExporter } from "./otel_logger"

/**
 * LO-03: the composition root for runtime logging.
 *
 * `LOG_LEVEL` is the single switch: `off` returns a silent logger (rollback /
 * disable without touching code), `debug|info|warn|error` enable structured
 * JSON on stdout. Nothing else in the process builds a sink or a Pino
 * instance, so there is exactly one owner of the stdout pipeline and exactly
 * one place to replace it.
 */

export interface ServerLoggerOptions {
  /** Test/probe seam: deliver to this destination instead of process.stdout. */
  destination?: LogDestination
  service?: string
  bindings?: Record<string, unknown>
  closeTimeoutMs?: number
}

export function createServerLogger(
  env: NodeJS.ProcessEnv = process.env,
  options: ServerLoggerOptions = {},
): Logger {
  const level: LogLevelSetting = parseLogLevel(env.LOG_LEVEL, "info")
  if (level === "off") return new SilentLogger()
  const counters = new LogCounters()
  const sink: LogSink = new BackpressureSink(
    options.destination ?? (process.stdout as unknown as LogDestination),
    counters,
    options.closeTimeoutMs !== undefined ? { closeTimeoutMs: options.closeTimeoutMs } : {},
  )
  return createPinoLogger({
    level,
    sink,
    counters,
    ...(options.closeTimeoutMs !== undefined ? { closeTimeoutMs: options.closeTimeoutMs } : {}),
    bindings: {
      service: options.service ?? "kefu-rag",
      pid: process.pid,
      ...options.bindings,
    },
  })
}

/**
 * LF-03: process-wide logging as a single composition root.
 *
 * stdout keeps its existing contract: one JSON object per line, same levels,
 * same redaction and byte ceiling. `LOG_FILE` (default on) adds two daily text
 * files using the WeKnora format: `system-YYYY-MM-DD.log` receives the same
 * records as stdout, `agent-YYYY-MM-DD.log` receives Agent run metadata only.
 * `LOG_LEVEL=off` silences stdout and both files.
 *
 * This is the only place that builds sinks, encoders and file streams; callers
 * receive the neutral `Logger` contract and never see Pino or `node:fs`.
 */
export type LogFileSetting = "on" | "off"

/** Only an explicit `off` disables file output; blank or unknown keeps the default. */
export function parseLogFileSetting(raw: string | undefined): LogFileSetting {
  return (raw ?? "").trim().toLowerCase() === "off" ? "off" : "on"
}

export interface ProcessLoggers {
  /** stdout JSON plus every other enabled system delivery: the daily file and OTel. */
  system: Logger
  /** Everything `system` delivers except stdout. The console mirror writes here so `console.*` never reaches stdout twice. */
  systemFile: Logger
  /** Agent run metadata through every enabled delivery: the daily file and OTel. */
  agent: Logger
  /** Flush both logs, close the file streams and the OTel delivery, then refuse further records. */
  close(): Promise<void>
}

export interface ProcessLoggerOptions {
  /** Test/probe seam: deliver to this destination instead of process.stdout. */
  destination?: LogDestination
  service?: string
  bindings?: Record<string, unknown>
  closeTimeoutMs?: number
  /** Test seam: wall clock used for rotation, naming and retention. */
  now?: () => Date
  /** Test seam: first file-delivery failure reporter. */
  onFileFailure?: (error: unknown) => void
  /** Retention window in days, today included (default 7). */
  retentionDays?: number
  /** Test seam: receives the OTel log records when `OTEL_LOGS_ENABLED` is on. */
  otelExporter?: OtelLogExporter
  /** Test seam: the first failed OTel export. The default writes one line to stderr. */
  onOtelFailure?: (records: number, reason: string) => void
}

export function createProcessLoggers(
  env: NodeJS.ProcessEnv = process.env,
  options: ProcessLoggerOptions = {},
): ProcessLoggers {
  const level: LogLevelSetting = parseLogLevel(env.LOG_LEVEL, "info")
  if (level === "off") {
    const silent = new SilentLogger()
    return { system: silent, systemFile: silent, agent: silent, close: () => Promise.resolve() }
  }

  const closeTimeoutMs = options.closeTimeoutMs
  const bindings = {
    service: options.service ?? "kefu-rag",
    pid: process.pid,
    ...options.bindings,
  }
  const build = (counters: LogCounters, destination: LogDestination, format: LogFormat): Logger => {
    const sink: LogSink = new BackpressureSink(
      destination,
      counters,
      closeTimeoutMs !== undefined ? { closeTimeoutMs } : {},
    )
    return createPinoLogger({
      level,
      sink,
      counters,
      format,
      bindings,
      ...(closeTimeoutMs !== undefined ? { closeTimeoutMs } : {}),
    })
  }

  const stdout = build(
    new LogCounters(),
    options.destination ?? (process.stdout as unknown as LogDestination),
    "json",
  )

  const otelConfig = resolveOtelLogsConfig(env)
  if (!otelConfig.enabled && otelConfig.warning) {
    void stdout.warn("otel_logs.disabled", { reason: otelConfig.warning })
  }
  const otel = otelConfig.enabled
    ? new OtelLogs(otelConfig, {
        ...(closeTimeoutMs !== undefined ? { closeTimeoutMs } : {}),
        ...(options.otelExporter !== undefined ? { exporter: options.otelExporter } : {}),
        ...(options.onOtelFailure !== undefined ? { onFirstFailure: options.onOtelFailure } : {}),
      })
    : undefined
  const buildOtel = otel
    ? (stream: LogStream): Logger => {
        const counters = new LogCounters()
        return build(counters, otel.destination(stream, counters), "json")
      }
    : undefined

  if (parseLogFileSetting(env.LOG_FILE) === "off") {
    const otelSystem = buildOtel?.("system")
    const system = otelSystem ? new TeeLogger([stdout, otelSystem]) : stdout
    const agent = buildOtel?.("agent") ?? new SilentLogger()
    let closePromise: Promise<void> | undefined
    return {
      system,
      systemFile: otelSystem ?? new SilentLogger(),
      agent,
      close: () => {
        closePromise ??= (async () => {
          await Promise.allSettled([system.close(), agent.close()])
          await otel?.close()
        })()
        return closePromise
      },
    }
  }

  const dir = resolveLogDir(env.LOG_DIR)
  const files: RotatingFileDestination[] = []
  const buildFile = (prefix: string): Logger => {
    const counters = new LogCounters()
    const destination = new RotatingFileDestination({
      dir,
      prefix,
      counters,
      ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.onFileFailure !== undefined ? { onFailure: options.onFileFailure } : {}),
    })
    files.push(destination)
    return build(counters, destination, "weknora")
  }

  const otelSystem = buildOtel?.("system")
  const systemText = buildFile("system")
  const systemFile = otelSystem ? new TeeLogger([systemText, otelSystem]) : systemText
  const system = new TeeLogger([stdout, systemFile])
  const otelAgent = buildOtel?.("agent")
  const agentText = buildFile("agent")
  const agent = otelAgent ? new TeeLogger([agentText, otelAgent]) : agentText
  let closePromise: Promise<void> | undefined
  return {
    system,
    systemFile,
    agent,
    close: () => {
      closePromise ??= (async () => {
        // Flush the sinks first, then close the file handles behind them.
        await Promise.allSettled([system.close(), agent.close()])
        await Promise.allSettled([
          ...files.map(async (destination) => destination.close()),
          otel?.close(),
        ])
      })()
      return closePromise
    },
  }
}
