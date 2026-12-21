import { Router, type Request, type Response } from "express"
import { z } from "zod"
import type { SqliteAdminAuditStore } from "../identity/admin_audit"
import { redactedFailureMessage } from "../ingestion/error_classification"
import { cleanupAuthorization, type CleanupAuthorizationRow } from "../ingestion/tracking/cleanup_authorization"
import type { DB } from "../ingestion/tracking/db"
import { DocumentRepo } from "../ingestion/tracking/doc_repo"
import { TaskRepo } from "../ingestion/tracking/task_repo"
import { isCleanupOperation } from "../knowledge/cleanup"
import { CLEANUP_OPS } from "../knowledge/retirement"
import { taskTraceFromScope } from "../tracing/contract"
import { requestScope } from "../tracing/express"
import type { TaskStatus } from "../types"
import { requireOperator } from "./operator_guard"

export type AdminTaskView = "dead_letters" | "failed" | "active"
export type AdminTaskOpFilter = "all" | "ingest" | "cleanup"

export interface SubQueueStatus {
  available: boolean
  pending: number
  running: number
  failed: number
}

export interface AdminTasksOverview {
  checkedAt: string
  core: {
    pending: number
    running: number
    failed: number
    cancelled: number
    completed: number
    deadLetters: number
  }
  subQueues: {
    wikiJobs: SubQueueStatus
    syncRuns: SubQueueStatus
    pageIndexSummaryJobs: SubQueueStatus
  }
}

export interface AdminTaskItem {
  taskId: number
  docId: string
  op: string
  status: TaskStatus | null
  isDeadLetter: boolean
  failCount: number
  documentTitle: string | null
  tenantId: string | null
  version: number | null
  sourceLifecycleState: string | null
  enqueuedAt: string | null
  claimedAt: string | null
  nextAttemptAt: string | null
  failedAt: string | null
  errorSummary: string | null
  failureCategory: string | null
  failureReasonCode: string | null
  canRequeue: boolean
  requeueBlockedReason: string | null
}

const adminTasksQuerySchema = z.object({
  view: z.enum(["dead_letters", "failed", "active"]).optional().default("dead_letters"),
  op: z.enum(["all", "ingest", "cleanup"]).optional().default("all"),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
})

const CLEANUP_OPS_SQL = CLEANUP_OPS.map((op) => `'${op}'`).join(", ")

const SUB_QUEUE_TABLES = {
  wikiJobs: "wiki_jobs",
  syncRuns: "sync_runs",
  pageIndexSummaryJobs: "page_index_summary_jobs",
} as const

type SubQueueKey = keyof typeof SUB_QUEUE_TABLES

interface StatusCountRow {
  status: string
  n: number
}

interface CountRow {
  n: number
}

interface RequeueCandidateRow extends CleanupAuthorizationRow {
  existing_task_id: number | null
  op: string
  status: string | null
  doc_status: string | null
  file_name: string | null
  has_raw_content: number
}

interface AdminTaskJoinedRow extends RequeueCandidateRow {
  task_id: number
  is_dead_letter: number
  fail_count: number
  enqueued_at: string | null
  claimed_at: string | null
  next_attempt_at: string | null
  dead_letter_error: string | null
  dead_letter_failed_at: string | null
  doc_title: string | null
  tenant_id: string | null
  version: number | null
  doc_failure_message: string | null
  doc_failure_at: string | null
  doc_failure_category: string | null
  doc_failure_reason_code: string | null
}

const REQUEUE_COLUMNS = `
  t.id AS existing_task_id,
  t.status,
  d.status AS doc_status,
  d.file_name,
  CASE WHEN d.raw_content IS NOT NULL AND length(d.raw_content) > 0 THEN 1 ELSE 0 END AS has_raw_content,
  d.activation_order,
  s.source_id, s.lifecycle_state, s.canonical_source_id, s.active_doc_id,
  a.activation_order AS active_activation_order
`

const VERSION_JOINS = `
  LEFT JOIN sources s ON s.source_id = d.source_id
  LEFT JOIN documents a ON a.doc_id = s.active_doc_id
`

type RequeueEligibility =
  | { ok: true }
  | { ok: false; reasonCode: string; message: string }

function hasTable(db: DB, tableName: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName) !== undefined
  )
}

function readSubQueueStatus(db: DB, key: SubQueueKey): SubQueueStatus {
  const tableName = SUB_QUEUE_TABLES[key]
  if (!hasTable(db, tableName)) {
    return { available: false, pending: 0, running: 0, failed: 0 }
  }
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM "${tableName}" GROUP BY status`)
    .all() as StatusCountRow[]
  let pending = 0
  let running = 0
  let failed = 0
  for (const row of rows) {
    if (row.status === "pending") pending = row.n
    else if (row.status === "running") running = row.n
    else if (row.status === "failed") failed = row.n
  }
  return { available: true, pending, running, failed }
}

function readOverview(db: DB): AdminTasksOverview {
  const coreCounts = {
    pending: 0,
    running: 0,
    failed: 0,
    cancelled: 0,
    completed: 0,
  }
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS n FROM task_pending_ops GROUP BY status`)
    .all() as StatusCountRow[]
  for (const row of rows) {
    if (row.status in coreCounts) {
      coreCounts[row.status as keyof typeof coreCounts] = row.n
    }
  }
  const deadLettersRow = db
    .prepare(`SELECT COUNT(*) AS n FROM task_dead_letters`)
    .get() as CountRow
  return {
    checkedAt: new Date().toISOString(),
    core: {
      ...coreCounts,
      deadLetters: deadLettersRow.n,
    },
    subQueues: {
      wikiJobs: readSubQueueStatus(db, "wikiJobs"),
      syncRuns: readSubQueueStatus(db, "syncRuns"),
      pageIndexSummaryJobs: readSubQueueStatus(db, "pageIndexSummaryJobs"),
    },
  }
}

function evaluateRequeue(input: RequeueCandidateRow): RequeueEligibility {
  if (input.existing_task_id === null || input.status === null) {
    return {
      ok: false,
      reasonCode: "task_not_found",
      message: "任务主记录已不存在，无法重放",
    }
  }
  if (input.status === "pending" || input.status === "running") {
    return {
      ok: false,
      reasonCode: "task_active",
      message: "任务正在排队或执行中，暂不可重放",
    }
  }
  if (input.status === "completed") {
    return {
      ok: false,
      reasonCode: "task_completed",
      message: "任务已完成，无需重放",
    }
  }
  if (input.status !== "failed" && input.status !== "cancelled") {
    return {
      ok: false,
      reasonCode: "task_not_terminal",
      message: "当前任务状态不允许重放",
    }
  }
  const auth = cleanupAuthorization(input)
  if (input.op === "ingest") {
    if (input.doc_status === null) {
      return {
        ok: false,
        reasonCode: "document_missing",
        message: "关联文档已不存在，无法重放摄取",
      }
    }
    if (auth.reason === "retired") {
      return {
        ok: false,
        reasonCode: "source_retired",
        message: "所属数据源已退役，禁止重放摄取",
      }
    }
    if (auth.reason === "superseded") {
      return {
        ok: false,
        reasonCode: "superseded",
        message: "文档已被新版替代，禁止重放摄取",
      }
    }
    if (input.doc_status !== "failed" && input.doc_status !== "cancelled") {
      return {
        ok: false,
        reasonCode: "document_not_retryable",
        message: "仅可重试失败或已取消的文档",
      }
    }
    if (input.file_name && !input.has_raw_content) {
      return {
        ok: false,
        reasonCode: "missing_raw_content",
        message: "缺少保留的原始文件字节，请重新上传文件",
      }
    }
    return { ok: true }
  }
  if (isCleanupOperation(input.op)) {
    if (input.doc_status === null) {
      return {
        ok: false,
        reasonCode: "document_missing",
        message: "关联文档已不存在，无法重放清理",
      }
    }
    if (!auth.allowed) {
      return {
        ok: false,
        reasonCode: auth.reason,
        message: "仅允许清理已退役来源或已被新版替代的文档",
      }
    }
    return { ok: true }
  }
  return {
    ok: false,
    reasonCode: "unsupported_op",
    message: "不支持的操作类型，无法重放",
  }
}

function opFilterCondition(opExpr: string, op: AdminTaskOpFilter): string | null {
  if (op === "ingest") return `${opExpr} = 'ingest'`
  if (op === "cleanup") return `${opExpr} IN (${CLEANUP_OPS_SQL})`
  return null
}

function toTaskItem(row: AdminTaskJoinedRow): AdminTaskItem {
  const isDeadLetter = row.is_dead_letter === 1
  const eligibility = evaluateRequeue(row)
  const showFailure = isDeadLetter || row.status === "failed"
  const rawError = isDeadLetter
    ? row.dead_letter_error
    : showFailure && row.op === "ingest"
      ? row.doc_failure_message
      : null
  const errorSummary = rawError ? redactedFailureMessage(rawError) : null
  const failedAt = isDeadLetter
    ? row.dead_letter_failed_at
    : showFailure && row.op === "ingest"
      ? row.doc_failure_at
      : null
  const showIngestFailureMeta = showFailure && row.op === "ingest"

  return {
    taskId: row.task_id,
    docId: row.doc_id,
    op: row.op,
    status: row.status as TaskStatus | null,
    isDeadLetter,
    failCount: row.fail_count,
    documentTitle: row.doc_title,
    tenantId: row.tenant_id,
    version: row.version,
    sourceLifecycleState: row.lifecycle_state,
    enqueuedAt: row.enqueued_at,
    claimedAt: row.claimed_at,
    nextAttemptAt: row.next_attempt_at,
    failedAt,
    errorSummary,
    failureCategory: showIngestFailureMeta ? row.doc_failure_category : null,
    failureReasonCode: showIngestFailureMeta ? row.doc_failure_reason_code : null,
    canRequeue: eligibility.ok,
    requeueBlockedReason: eligibility.ok ? null : eligibility.message,
  }
}

function listTasks(
  db: DB,
  params: { view: AdminTaskView; op: AdminTaskOpFilter; page: number; pageSize: number },
): { items: AdminTaskItem[]; total: number } {
  const offset = (params.page - 1) * params.pageSize
  const docMetaCols = `
    ${REQUEUE_COLUMNS},
    d.title AS doc_title,
    d.tenant_id AS tenant_id,
    d.version AS version,
    CASE WHEN json_valid(d.metadata) THEN json_extract(d.metadata, '$.system.failure.message') ELSE NULL END AS doc_failure_message,
    CASE WHEN json_valid(d.metadata) THEN json_extract(d.metadata, '$.system.failure.failedAt') ELSE NULL END AS doc_failure_at,
    CASE WHEN json_valid(d.metadata) THEN json_extract(d.metadata, '$.system.failure.category') ELSE NULL END AS doc_failure_category,
    CASE WHEN json_valid(d.metadata) THEN json_extract(d.metadata, '$.system.failure.reasonCode') ELSE NULL END AS doc_failure_reason_code
  `

  // Every JOIN matches a PRIMARY KEY (documents.doc_id, sources.source_id) or
  // UNIQUE key (task_dead_letters.task_id), so row counts never fan out.
  if (params.view === "dead_letters") {
    const opClause = opFilterCondition("COALESCE(t.op, dl.op)", params.op)
    const where = opClause ? `WHERE ${opClause}` : ""
    const fromSql = `
      FROM task_dead_letters dl
      LEFT JOIN task_pending_ops t ON t.id = dl.task_id
      LEFT JOIN documents d ON d.doc_id = COALESCE(t.doc_id, dl.doc_id)
      ${VERSION_JOINS}
      ${where}
    `
    const total = (db.prepare(`SELECT COUNT(*) AS n ${fromSql}`).get() as CountRow).n
    const rows = db
      .prepare(
        `SELECT
          dl.task_id AS task_id,
          COALESCE(t.doc_id, dl.doc_id) AS doc_id,
          COALESCE(t.op, dl.op) AS op,
          1 AS is_dead_letter,
          COALESCE(t.fail_count, dl.fail_count) AS fail_count,
          t.enqueued_at AS enqueued_at,
          t.claimed_at AS claimed_at,
          t.next_attempt_at AS next_attempt_at,
          dl.error_message AS dead_letter_error,
          dl.failed_at AS dead_letter_failed_at,
          ${docMetaCols}
        ${fromSql}
        ORDER BY dl.failed_at DESC, dl.id DESC
        LIMIT ? OFFSET ?`,
      )
      .all(params.pageSize, offset) as AdminTaskJoinedRow[]
    return { items: rows.map(toTaskItem), total }
  }

  const conditions = [
    params.view === "failed"
      ? `t.status = 'failed'`
      : `t.status IN ('pending', 'running')`,
  ]
  const opClause = opFilterCondition("t.op", params.op)
  if (opClause) conditions.push(opClause)
  const fromSql = `
    FROM task_pending_ops t
    LEFT JOIN task_dead_letters dl ON dl.task_id = t.id
    LEFT JOIN documents d ON d.doc_id = t.doc_id
    ${VERSION_JOINS}
    WHERE ${conditions.join(" AND ")}
  `
  const orderBy =
    params.view === "failed"
      ? `ORDER BY COALESCE(dl.failed_at, CASE WHEN t.op = 'ingest' AND json_valid(d.metadata) THEN json_extract(d.metadata, '$.system.failure.failedAt') ELSE NULL END, t.claimed_at, t.enqueued_at) DESC, t.id DESC`
      : `ORDER BY CASE t.status WHEN 'running' THEN 0 ELSE 1 END ASC, t.enqueued_at ASC, t.id ASC`

  const total = (db.prepare(`SELECT COUNT(*) AS n ${fromSql}`).get() as CountRow).n
  const rows = db
    .prepare(
      `SELECT
        t.id AS task_id,
        t.doc_id AS doc_id,
        t.op AS op,
        CASE WHEN dl.task_id IS NOT NULL THEN 1 ELSE 0 END AS is_dead_letter,
        t.fail_count AS fail_count,
        t.enqueued_at AS enqueued_at,
        t.claimed_at AS claimed_at,
        t.next_attempt_at AS next_attempt_at,
        dl.error_message AS dead_letter_error,
        dl.failed_at AS dead_letter_failed_at,
        ${docMetaCols}
      ${fromSql}
      ${orderBy}
      LIMIT ? OFFSET ?`,
    )
    .all(params.pageSize, offset) as AdminTaskJoinedRow[]
  return { items: rows.map(toTaskItem), total }
}

function parseTaskId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Operator-only background task queue and dead-letter visibility surface.
 *
 *   GET  /api/admin/tasks/overview
 *   GET  /api/admin/tasks?view=dead_letters|failed|active&op=all|ingest|cleanup&page=1&pageSize=20
 *   POST /api/admin/tasks/:taskId/requeue
 *
 * Mounted behind `managementAccessMiddleware` (401 when unauthenticated in
 * enforced mode); every route calls `requireOperator` before touching SQLite.
 * No delete or ignore endpoint is exposed for dead letters.
 */
export function createAdminTasksRouter(options: {
  db: DB
  audit: SqliteAdminAuditStore
}): Router {
  const router = Router()
  const docRepo = new DocumentRepo(options.db)
  const taskRepo = new TaskRepo(options.db)

  router.get("/admin/tasks/overview", (_req: Request, res: Response) => {
    if (!requireOperator(res)) return
    res.json(readOverview(options.db))
  })

  router.get("/admin/tasks", (req: Request, res: Response) => {
    if (!requireOperator(res)) return
    const parsed = adminTasksQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid_query",
        message: "查询参数无效：view 为 dead_letters/failed/active，op 为 all/ingest/cleanup，page>=1，pageSize 为 1-100",
      })
      return
    }
    const { view, op, page, pageSize } = parsed.data
    const result = listTasks(options.db, { view, op, page, pageSize })
    res.json({
      items: result.items,
      page,
      pageSize,
      total: result.total,
    })
  })

  router.post("/admin/tasks/:taskId/requeue", (req: Request, res: Response) => {
    const operator = requireOperator(res)
    if (!operator) return
    const taskId = parseTaskId(String(req.params.taskId))
    if (taskId === null) {
      res.status(400).json({ error: "invalid_task_id", message: "任务 ID 必须为正整数" })
      return
    }

    const trace = taskTraceFromScope(requestScope(res))
    const outcome = options.db.transaction(() => {
      const row = options.db
        .prepare(
          `SELECT t.doc_id, t.op, ${REQUEUE_COLUMNS}
          FROM task_pending_ops t
          LEFT JOIN documents d ON d.doc_id = t.doc_id
          ${VERSION_JOINS}
          WHERE t.id = ?`,
        )
        .get(taskId) as RequeueCandidateRow | undefined

      if (!row) {
        return { status: 404 as const, body: { error: "task_not_found", message: "未找到对应任务" } }
      }

      const eligibility = evaluateRequeue(row)
      if (!eligibility.ok) {
        return {
          status: 409 as const,
          body: { error: eligibility.reasonCode, message: eligibility.message },
        }
      }

      if (!taskRepo.requeue(taskId, trace)) {
        return {
          status: 409 as const,
          body: { error: "requeue_conflict", message: "任务状态已变化，请刷新后重试" },
        }
      }
      if (row.op === "ingest") {
        docRepo.updateStatus(row.doc_id, "pending")
      }
      options.audit.record({
        actor: operator.subjectId,
        target: `task:${taskId}`,
        action: "requeue_task",
      })
      return {
        status: 200 as const,
        body: {
          ok: true,
          taskId,
          docId: row.doc_id,
          op: row.op,
          status: "pending" as const,
        },
      }
    })()

    res.status(outcome.status).json(outcome.body)
  })

  return router
}
