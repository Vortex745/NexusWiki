import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { Button as UiButton } from "../ui/Button"
import { EmptyState, Select } from "../ui/Controls"
import { Icon } from "../ui/Icon"
import { Clock, RefreshCw, RotateCcw } from "../ui/icons"
import { Alert } from "../arc/alert/alert"
import SegmentedControl from "../arc/segmented-control/segmented-control"
import {
  SortableDataTable,
  type DataColumn,
} from "../arc/sortable-data-table/sortable-data-table"
import { Tooltip } from "../arc/tooltip/tooltip"
import { Toast, type ToastMessage } from "../Toast"
import {
  requeueAdminTask,
  type AdminTaskItem,
  type AdminTaskOpFilter,
  type AdminTaskView,
  type SubQueueStatus,
} from "../../lib/adminApi"
import {
  adminTaskKeys,
  adminTasksListQueryOptions,
  adminTasksOverviewQueryOptions,
} from "../../lib/queries/admin"

const PAGE_SIZE = 20

const OP_LABELS: Record<string, string> = {
  ingest: "文档摄取",
  cleanup_es: "ES 清理",
  cleanup_neo4j: "Neo4j 清理",
  cleanup_pageindex: "摘要清理",
  cleanup_images: "图片清理",
}

const VIEW_OPTIONS: Array<{ value: AdminTaskView; label: string }> = [
  { value: "dead_letters", label: "死信" },
  { value: "failed", label: "失败" },
  { value: "active", label: "排队中" },
]

const BLOCKED_LABELS: Array<{ match: string; label: string }> = [
  { match: "数据源已退役", label: "源已退役" },
  { match: "仅允许清理", label: "不可清理" },
  { match: "文档已被新版替代", label: "已被替代" },
  { match: "原始文件字节", label: "缺少原件" },
  { match: "关联文档已不存在", label: "文档缺失" },
  { match: "主记录已不存在", label: "记录缺失" },
  { match: "排队或执行中", label: "执行中" },
  { match: "已完成", label: "已完成" },
  { match: "不支持的操作", label: "不支持" },
]

function shortBlockedLabel(reason: string | null): string {
  if (!reason) return "不可用"
  const hit = BLOCKED_LABELS.find((entry) => reason.includes(entry.match))
  return hit ? hit.label : "不可用"
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function formatCompactTime(iso: string | null): string {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatFullTime(iso: string | null): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function opLabel(op: string): string {
  return OP_LABELS[op] ?? op
}

function statusMeta(item: { isDeadLetter: boolean; status: AdminTaskItem["status"] }): { label: string; dotClass: string; textClass: string } {
  if (item.isDeadLetter) {
    return { label: "死信", dotClass: "bg-danger", textClass: "text-danger" }
  }
  switch (item.status) {
    case "failed":
      return { label: "失败", dotClass: "bg-danger", textClass: "text-danger" }
    case "running":
      return { label: "运行中", dotClass: "bg-warning", textClass: "text-ink" }
    case "pending":
      return { label: "排队中", dotClass: "bg-faint", textClass: "text-ink" }
    case "cancelled":
      return { label: "已取消", dotClass: "bg-faint", textClass: "text-faint" }
    case "completed":
      return { label: "已完成", dotClass: "bg-success", textClass: "text-success" }
    default:
      return { label: "记录缺失", dotClass: "bg-faint", textClass: "text-faint" }
  }
}

function taskTimeValue(item: AdminTaskItem, view: AdminTaskView): string | null {
  if (view === "dead_letters" || item.isDeadLetter || view === "failed") {
    return item.failedAt ?? item.claimedAt ?? item.enqueuedAt
  }
  if (item.status === "running") return item.claimedAt ?? item.enqueuedAt
  return item.nextAttemptAt ?? item.enqueuedAt
}

function shortDocId(docId: string): string {
  return docId.length > 14 ? `${docId.slice(0, 8)}…${docId.slice(-4)}` : docId
}

type TaskTableRow = {
  taskId: number
  docId: string
  op: string
  status: AdminTaskItem["status"]
  isDeadLetter: boolean
  failCount: number
  documentTitle: string | null
  tenantId: string | null
  version: number | null
  errorSummary: string | null
  canRequeue: boolean
  requeueBlockedReason: string | null
  timeValue: string | null
}

export function TaskQueuePanel({
  view,
  op,
  page,
  onViewChange,
  onOpChange,
  onPageChange,
}: {
  view: AdminTaskView
  op: AdminTaskOpFilter
  page: number
  onViewChange: (view: AdminTaskView) => void
  onOpChange: (op: AdminTaskOpFilter) => void
  onPageChange: (page: number) => void
}) {
  const queryClient = useQueryClient()
  const [busyTaskId, setBusyTaskId] = useState<number | null>(null)
  const [toast, setToast] = useState<ToastMessage | null>(null)

  const showNotice = (text: string, tone: "success" | "error" = "success") => {
    setToast({ text, tone, key: Date.now() })
  }

  const overviewQuery = useQuery(adminTasksOverviewQueryOptions())
  const listQuery = useQuery(
    adminTasksListQueryOptions({
      view,
      op,
      page,
      pageSize: PAGE_SIZE,
    }),
  )

  const requeueMutation = useMutation({
    mutationFn: (taskId: number) => requeueAdminTask(taskId),
    onSuccess: (result) => {
      showNotice(`任务 #${result.taskId} 已重放`)
      void queryClient.invalidateQueries({ queryKey: adminTaskKeys.all })
    },
    onError: (reason: unknown) => {
      showNotice(reason instanceof Error ? reason.message : "重放失败", "error")
    },
  })

  const handleRequeue = async (taskId: number) => {
    setBusyTaskId(taskId)
    try {
      await requeueMutation.mutateAsync(taskId)
    } finally {
      setBusyTaskId(null)
    }
  }

  const refreshAll = () => {
    void Promise.all([overviewQuery.refetch(), listQuery.refetch()])
  }

  const overview = overviewQuery.data ?? null
  const refreshError =
    overviewQuery.error instanceof Error
      ? overviewQuery.error.message
      : listQuery.error instanceof Error
        ? listQuery.error.message
        : null
  const items = listQuery.data?.items ?? []
  const rows: TaskTableRow[] = items.map((item) => ({
    taskId: item.taskId,
    docId: item.docId,
    op: item.op,
    status: item.status,
    isDeadLetter: item.isDeadLetter,
    failCount: item.failCount,
    documentTitle: item.documentTitle,
    tenantId: item.tenantId,
    version: item.version,
    errorSummary: item.errorSummary,
    canRequeue: item.canRequeue,
    requeueBlockedReason: item.requeueBlockedReason,
    timeValue: taskTimeValue(item, view),
  }))
  const total = listQuery.data?.total ?? 0
  const pageSize = listQuery.data?.pageSize ?? PAGE_SIZE
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const refreshing = overviewQuery.isFetching || listQuery.isFetching

  const columns: DataColumn<TaskTableRow>[] = [
    {
      key: "taskId",
      label: "任务",
      sortable: false,
      numeric: false,
      width: "12%",
      render: (_value, row) => (
        <div className="min-w-0 leading-snug">
          <div className="font-mono text-[11px] text-faint tabular-nums">#{row.taskId}</div>
          <div className="truncate text-xs font-medium text-ink">{opLabel(row.op)}</div>
        </div>
      ),
    },
    {
      key: "documentTitle",
      label: "文档",
      sortable: false,
      width: "21%",
      render: (_value, row) => (
        <div className="min-w-0 leading-snug">
          <div className={row.documentTitle ? "truncate text-xs font-medium text-ink" : "text-xs text-faint"}>
            {row.documentTitle ?? "文档缺失"}
          </div>
          <div className="truncate text-[11px] text-faint tabular-nums">
            {row.tenantId
              ? row.version !== null
                ? `${row.tenantId} · v${row.version}`
                : row.tenantId
              : shortDocId(row.docId)}
          </div>
        </div>
      ),
    },
    {
      key: "status",
      label: "状态",
      sortable: false,
      width: "9%",
      render: (_value, row) => {
        const status = statusMeta(row)
        return (
          <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium ${status.textClass}`}>
            <span className={`size-1.5 flex-none rounded-full ${status.dotClass}`} aria-hidden />
            {status.label}
          </span>
        )
      },
    },
    {
      key: "failCount",
      label: "失败",
      sortable: false,
      numeric: true,
      width: "7%",
      render: (value) => (
        <span className="text-xs font-medium text-ink tabular-nums">{String(value)}</span>
      ),
    },
    {
      key: "errorSummary",
      label: "错误",
      sortable: false,
      width: "21%",
      render: (_value, row) =>
        row.errorSummary ? (
          <Tooltip content={row.errorSummary}>
            <span className="block truncate text-xs text-ink/80">{row.errorSummary}</span>
          </Tooltip>
        ) : (
          <span className="text-xs text-faint">—</span>
        ),
    },
    {
      key: "timeValue",
      label: "时间",
      sortable: false,
      width: "12%",
      render: (_value, row) =>
        row.timeValue ? (
          <Tooltip content={formatFullTime(row.timeValue)}>
            <span className="whitespace-nowrap text-xs text-faint tabular-nums">
              {formatCompactTime(row.timeValue)}
            </span>
          </Tooltip>
        ) : (
          <span className="text-xs text-faint">—</span>
        ),
    },
    {
      key: "actions",
      label: "操作",
      sortable: false,
      width: "18%",
      render: (_value, row) => {
        const isBusy = busyTaskId === row.taskId
        if (row.canRequeue) {
          return (
            <UiButton
              variant="outline"
              size="xs"
              type="button"
              disabled={isBusy}
              onClick={() => void handleRequeue(row.taskId)}
            >
              <Icon
                data-icon="inline-start"
                icon={RotateCcw}
                strokeWidth={1.5}
                className="size-3"
              />
              {isBusy ? "处理中…" : "重放"}
            </UiButton>
          )
        }
        return (
          <Tooltip content={row.requeueBlockedReason ?? "当前不可重放"}>
            <span className="inline-flex items-center gap-2 whitespace-nowrap">
              <span className="text-[11px] text-faint">{shortBlockedLabel(row.requeueBlockedReason)}</span>
              <UiButton
                variant="ghost"
                size="xs"
                type="button"
                disabled
              >
                重放
              </UiButton>
            </span>
          </Tooltip>
        )
      },
    },
  ]

  return (
    <div className="flex flex-col gap-6">
      {refreshError ? (
        <Alert tone="danger" title="数据刷新失败">
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{refreshError}</span>
            <UiButton variant="ghost" size="xs" type="button" onClick={refreshAll}>
              重试
            </UiButton>
          </span>
        </Alert>
      ) : null}

      <section aria-label="队列概览" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-3">
            <h2 className="text-sm font-semibold text-ink">队列概览</h2>
            {overview ? (
              <span className="text-xs text-faint tabular-nums">
                已完成 {overview.core.completed} · 已取消 {overview.core.cancelled}
              </span>
            ) : null}
          </div>
          <UiButton
            variant="outline"
            size="sm"
            type="button"
            disabled={refreshing}
            onClick={refreshAll}
          >
            <Icon
              data-icon="inline-start"
              icon={RefreshCw}
              strokeWidth={1.5}
              className={refreshing ? "size-3.5 t-trace-spin" : "size-3.5"}
            />
            刷新
          </UiButton>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <OverviewStat
            label="死信"
            value={overview?.core.deadLetters ?? null}
            tone={(overview?.core.deadLetters ?? 0) > 0 ? "danger" : undefined}
          />
          <OverviewStat
            label="失败"
            value={overview?.core.failed ?? null}
            tone={(overview?.core.failed ?? 0) > 0 ? "danger" : undefined}
          />
          <OverviewStat
            label="排队中"
            value={overview?.core.pending ?? null}
          />
          <OverviewStat
            label="运行中"
            value={overview?.core.running ?? null}
            tone={(overview?.core.running ?? 0) > 0 ? "warning" : undefined}
          />
        </div>

        <div className="grid grid-cols-1 divide-y divide-line rounded-[12px] border border-line bg-surface md:grid-cols-3 md:divide-x md:divide-y-0">
          <SubQueueCell label="Wiki 生成" status={overview?.subQueues.wikiJobs ?? null} />
          <SubQueueCell label="站点同步" status={overview?.subQueues.syncRuns ?? null} />
          <SubQueueCell label="摘要索引" status={overview?.subQueues.pageIndexSummaryJobs ?? null} />
        </div>
      </section>

      <section aria-label="任务列表" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold text-ink">任务列表</h2>
            <SegmentedControl
              label="任务状态"
              options={VIEW_OPTIONS}
              value={view}
              onValueChange={(next) => onViewChange(next as AdminTaskView)}
            />
          </div>

          <Select
            aria-label="操作类型"
            value={op}
            onChange={(event: React.ChangeEvent<HTMLSelectElement>) => {
              onOpChange(event.target.value as AdminTaskOpFilter)
            }}
            wrapperClassName="w-28 flex-none"
            size="sm"
          >
            <option value="all">全部操作</option>
            <option value="ingest">文档摄取</option>
            <option value="cleanup">退役清理</option>
          </Select>
        </div>

        {listQuery.isPending && rows.length === 0 ? (
          <p className="py-8 text-center text-xs text-faint" role="status">正在读取…</p>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={Clock}
            message={
              view === "dead_letters"
                ? "没有死信任务"
                : view === "failed"
                  ? "没有失败任务"
                  : "没有排队或运行中的任务"
            }
          />
        ) : (
          <>
            <SortableDataTable
              rows={rows}
              columns={columns}
              rowKey="taskId"
              caption="后台任务列表"
            />
            <div className="flex items-center justify-between text-xs text-faint">
              <span className="tabular-nums">共 {total} 条</span>
              <div className="flex items-center gap-1">
                <UiButton
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={page <= 1 || listQuery.isFetching}
                  onClick={() => onPageChange(Math.max(1, page - 1))}
                >
                  上一页
                </UiButton>
                <span className="px-2 tabular-nums">
                  {page} / {pageCount}
                </span>
                <UiButton
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={page >= pageCount || listQuery.isFetching}
                  onClick={() => onPageChange(Math.min(pageCount, page + 1))}
                >
                  下一页
                </UiButton>
              </div>
            </div>
          </>
        )}
      </section>

      <Toast toast={toast} />
    </div>
  )
}

function OverviewStat({
  label,
  value,
  tone,
}: {
  label: string
  value: number | null
  tone?: "danger" | "warning"
}) {
  const toneClass =
    tone === "danger"
      ? "text-danger"
      : tone === "warning"
        ? "text-warning"
        : "text-ink"
  return (
    <div className="rounded-[12px] border border-line bg-surface px-4 py-3">
      <p className="text-[11px] text-faint">{label}</p>
      <p className={`mt-1 text-lg font-semibold leading-none tabular-nums ${toneClass}`}>
        {value === null ? "—" : value}
      </p>
    </div>
  )
}

function SubQueueCell({
  label,
  status,
}: {
  label: string
  status: SubQueueStatus | null
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
      <span className="shrink-0 font-medium text-ink">{label}</span>
      {!status ? (
        <span className="text-faint">—</span>
      ) : !status.available ? (
        <span className="text-faint">未建表</span>
      ) : (
        <span className="whitespace-nowrap text-faint tabular-nums">
          排队 {status.pending} · 运行 {status.running} ·{" "}
          <span className={status.failed > 0 ? "text-danger" : undefined}>
            失败 {status.failed}
          </span>
        </span>
      )}
    </div>
  )
}
