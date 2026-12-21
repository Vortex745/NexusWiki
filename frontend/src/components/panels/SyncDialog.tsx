import { Pause, Play, RefreshCw, Trash2 } from "lucide-react"
import { Button as UiButton } from "@/components/ui/Button"
import { Alert } from "@/components/arc/alert/alert"
import { Input } from "@/components/arc/input/input"
import { PanelBody, PanelDialog } from "../ui/Dialog"
import { useCallback, useState } from "react"
import { useQuery } from "@tanstack/react-query"

import { cn } from "../../lib/cn"
import { Select } from "../ui/Controls"
import {
  createSyncSource,
  deleteSyncSource,
  fetchSyncSources,
  formatSyncFailureKind,
  formatSyncPageStatus,
  formatSyncSummary,
  formatSyncTimestamp,
  runSyncSource,
  updateSyncSource,
  type SyncDataSourcePayload,
  type SyncRunDetailPayload,
  type SyncRunPagePayload,
  type SyncRunPayload,
} from "../../lib/api"

/**
 * Administrator URL/sitemap sync data-source panel for one knowledge base.
 * Manual sync runs POST /sync-data-sources/:id/run and load the durable
 * per-page run log via GET /sync-data-sources/:id/runs/:runId.
 */

const INTERVALS = [
  { id: "manual", label: "手动" },
  { id: "1h", label: "每小时" },
  { id: "6h", label: "每 6 小时" },
  { id: "24h", label: "每 24 小时" },
] as const

const RUN_STATUS_LABELS: Record<SyncRunPayload["status"], string> = {
  pending: "等待中",
  running: "执行中",
  completed: "已完成",
  failed: "执行失败",
}

function runStatusClassName(status: SyncRunPayload["status"]): string {
  if (status === "failed") return "bg-danger-subtle text-danger"
  if (status === "pending" || status === "running") {
    return "bg-warning-subtle text-warning"
  }
  return "bg-surface text-ink"
}

function pageStatusClassName(status: SyncRunPagePayload["status"]): string {
  if (status === "failed") return "bg-danger-subtle text-danger"
  if (status === "missing") return "bg-warning-subtle text-warning"
  if (status === "unchanged") return "bg-surface-subtle text-faint"
  return "bg-surface-subtle text-ink"
}

export function SyncDialog({
  open,
  knowledgeBase,
  onClose,
}: {
  open: boolean
  knowledgeBase: { id: string; name: string } | null
  onClose: () => void
}) {
  const kbId = knowledgeBase?.id ?? null
  const [kind, setKind] = useState<"url" | "sitemap">("url")
  const [uri, setUri] = useState("")
  const [interval, setInterval] = useState<string>("manual")
  const [busy, setBusy] = useState(false)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [lastReport, setLastReport] = useState<SyncRunDetailPayload | null>(
    null,
  )

  const sessionKey = open ? (kbId ?? "") : "closed"
  const [lastSessionKey, setLastSessionKey] = useState(sessionKey)
  if (lastSessionKey !== sessionKey) {
    setLastSessionKey(sessionKey)
    setUri("")
    setInterval("manual")
    setActionError(null)
    setLastReport(null)
  }

  const sourcesQuery = useQuery({
    queryKey: ["sync-sources", kbId],
    enabled: open && Boolean(kbId),
    queryFn: () => fetchSyncSources(kbId!),
    staleTime: 0,
    retry: false,
  })

  const sources = sourcesQuery.data ?? []
  const error =
    actionError ??
    (sourcesQuery.error
      ? sourcesQuery.error instanceof Error
        ? sourcesQuery.error.message
        : "同步源读取失败"
      : null)

  const refresh = useCallback(() => {
    if (!kbId) return
    void sourcesQuery.refetch()
  }, [kbId, sourcesQuery])

  const create = () => {
    if (!kbId || !uri.trim() || busy) return
    setBusy(true)
    setActionError(null)
    createSyncSource(kbId, {
      kind,
      uri: uri.trim(),
      ...(interval !== "manual" ? { interval } : {}),
    })
      .then(() => {
        setUri("")
        refresh()
      })
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步源创建失败"),
      )
      .finally(() => setBusy(false))
  }

  const runOnce = (id: string) => {
    if (busy) return
    setBusy(true)
    setRunningId(id)
    setActionError(null)
    runSyncSource(id)
      .then((report) => {
        setLastReport(report)
        refresh()
      })
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步执行失败"),
      )
      .finally(() => {
        setRunningId(null)
        setBusy(false)
      })
  }

  const toggleState = (source: SyncDataSourcePayload) => {
    if (busy) return
    setBusy(true)
    setActionError(null)
    updateSyncSource(source.id, {
      state: source.state === "active" ? "paused" : "active",
    })
      .then(refresh)
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步源更新失败"),
      )
      .finally(() => setBusy(false))
  }

  const remove = (id: string) => {
    if (busy) return
    setBusy(true)
    setActionError(null)
    deleteSyncSource(id)
      .then(refresh)
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步源删除失败"),
      )
      .finally(() => setBusy(false))
  }

  const lastReportSummary = lastReport
    ? formatSyncSummary(lastReport.run.summary)
    : null
  const lastReportTimestamp = lastReport
    ? formatSyncTimestamp(lastReport.run.updatedAt || lastReport.run.createdAt)
    : null

  return (
    <PanelDialog
      open={open}
      onClose={onClose}
      titleId="sync-title"
      title={`同步数据源${knowledgeBase ? ` · ${knowledgeBase.name}` : ""}`}
      className="sm:max-w-3xl"
    >
      <PanelBody className="gap-4">
        {error ? (
          <Alert tone="danger" title="操作失败">
            {error}
          </Alert>
        ) : null}

        <section className="rounded-2xl bg-surface-subtle p-4">
          <h3 className="text-xs font-medium text-ink">新建数据源</h3>
          <div className="mt-4 flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <Select
              size="sm"
              value={kind}
              onChange={(event) =>
                setKind(event.target.value as "url" | "sitemap")
              }
              aria-label="资源类型"
              wrapperClassName="w-32 flex-none"
              className="h-9 rounded-lg border-line px-3"
            >
              <option value="url">URL</option>
              <option value="sitemap">Sitemap</option>
            </Select>
            <div className="min-w-[200px] flex-1">
              <Input
                value={uri}
                onChange={(event) => setUri(event.target.value)}
                placeholder="https://example.com/policy 或 sitemap.xml"
                maxLength={2000}
                aria-label="资源地址"
                className="h-9 rounded-lg border-line px-3"
              />
            </div>
            <Select
              size="sm"
              value={interval}
              onChange={(event) => setInterval(event.target.value)}
              aria-label="同步间隔"
              wrapperClassName="w-36 flex-none"
              className="h-9 rounded-lg border-line px-3"
            >
              {INTERVALS.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </Select>
            <UiButton
              variant="default"
              size="sm"
              type="button"
              onClick={create}
              disabled={busy || !uri.trim()}
              title="创建数据源"
              className="h-9 flex-none rounded-lg px-4 text-sm"
            >
              创建
            </UiButton>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-faint">
            复用安全抓取规则（拒绝内网、校验重定向、限制体积），内容未变化时不生成新版本。
          </p>
        </section>

        {lastReport ? (
          <section className="rounded-2xl bg-surface-subtle p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-medium text-ink">最近一次同步</h3>
                <span
                  className={cn(
                    "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
                    runStatusClassName(lastReport.run.status),
                  )}
                >
                  {RUN_STATUS_LABELS[lastReport.run.status]}
                </span>
              </div>
              {lastReportSummary || lastReportTimestamp ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-faint tabular-nums">
                  {lastReportSummary ? <span>{lastReportSummary}</span> : null}
                  {lastReportTimestamp ? (
                    <span>{lastReportTimestamp}</span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {lastReport.run.status === "failed" &&
            lastReport.pages.length === 0 ? (
              <Alert tone="danger" title="同步未完成" className="mt-4">
                {lastReport.run.error ?? "同步任务执行失败，请稍后重试。"}
              </Alert>
            ) : null}

            {lastReport.run.status === "failed" &&
            lastReport.pages.length > 0 &&
            lastReport.run.error ? (
              <p className="mt-4 rounded-lg bg-danger-subtle px-4 py-2 text-xs leading-relaxed text-danger">
                {lastReport.run.error}
              </p>
            ) : null}

            {lastReport.pages.length > 0 ? (
              <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl bg-surface">
                {lastReport.pages.map((page, index) => (
                  <li
                    key={`${page.runId}:${page.uri}:${page.status}:${index}`}
                    className="px-4 py-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "inline-flex flex-none items-center rounded-md px-2 py-0.5 text-xs font-medium",
                          pageStatusClassName(page.status),
                        )}
                      >
                        {formatSyncPageStatus(page.status)}
                      </span>
                      {page.failureKind ? (
                        <span className="inline-flex flex-none items-center rounded-md bg-warning-subtle px-2 py-0.5 text-xs font-medium text-warning">
                          {formatSyncFailureKind(page.failureKind)}
                        </span>
                      ) : null}
                      <span
                        className="min-w-0 flex-1 truncate text-xs text-ink"
                        title={page.uri}
                      >
                        {page.uri}
                      </span>
                      {page.version !== null ? (
                        <span className="flex-none text-xs text-faint tabular-nums">
                          v{page.version}
                        </span>
                      ) : null}
                    </div>
                    {page.detail ? (
                      <p
                        className="mt-2 line-clamp-2 break-all text-xs leading-relaxed text-faint"
                        title={page.detail}
                      >
                        {page.detail}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : lastReport.run.status !== "failed" ? (
              <p className="mt-4 text-xs text-faint">本次未读取到页面记录。</p>
            ) : null}
          </section>
        ) : null}

        <section className="rounded-2xl bg-surface-subtle p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-ink">数据源列表</h3>
            <span className="text-xs text-faint tabular-nums">
              共 {sources.length} 项
            </span>
          </div>
          {sources.length === 0 ? (
            <p className="mt-4 text-xs text-faint">
              {sourcesQuery.isLoading ? "正在读取数据源" : "暂无同步数据源。"}
            </p>
          ) : (
            <ul className="mt-4 divide-y divide-line overflow-hidden rounded-xl bg-surface">
              {sources.map((source) => {
                const formattedTime = formatSyncTimestamp(source.lastSyncAt)
                const formattedSummary = formatSyncSummary(
                  source.lastSyncStatus,
                )
                const isRunning = runningId === source.id
                const intervalLabel =
                  INTERVALS.find((entry) => entry.id === source.interval)
                    ?.label ?? source.interval
                return (
                  <li
                    key={source.id}
                    className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            "inline-flex items-center rounded-md bg-surface-subtle px-2 py-0.5 text-xs font-medium",
                            source.state === "active"
                              ? "text-ink"
                              : "text-faint",
                          )}
                        >
                          {source.state === "active" ? "启用" : "已暂停"}
                        </span>
                        <span className="inline-flex items-center rounded-md bg-surface-subtle px-2 py-0.5 text-xs text-faint">
                          {source.kind === "url" ? "URL" : "Sitemap"}
                        </span>
                        <span className="text-xs text-faint tabular-nums">
                          {intervalLabel}
                        </span>
                      </div>
                      <p
                        className="truncate text-sm font-medium text-ink"
                        title={source.uri}
                      >
                        {source.uri}
                      </p>
                      <p className="text-xs text-faint tabular-nums">
                        {formattedSummary || formattedTime
                          ? [
                              formattedTime ? `上次同步 ${formattedTime}` : null,
                              formattedSummary,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : "尚未同步"}
                      </p>
                    </div>
                    <div className="flex flex-none flex-wrap items-center gap-2">
                      <UiButton
                        variant="default"
                        size="sm"
                        type="button"
                        onClick={() => runOnce(source.id)}
                        disabled={busy || source.state !== "active"}
                        className="h-8 gap-1 rounded-lg px-3 text-xs"
                      >
                        <RefreshCw
                          className={cn(
                            "size-3.5",
                            isRunning && "animate-spin",
                          )}
                          strokeWidth={1.5}
                          aria-hidden="true"
                        />
                        {isRunning ? "同步中" : "立即同步"}
                      </UiButton>
                      <UiButton
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() => toggleState(source)}
                        disabled={busy}
                        className="h-8 gap-1 rounded-lg px-3 text-xs"
                      >
                        {source.state === "active" ? (
                          <Pause
                            className="size-3.5"
                            strokeWidth={1.5}
                            aria-hidden="true"
                          />
                        ) : (
                          <Play
                            className="size-3.5"
                            strokeWidth={1.5}
                            aria-hidden="true"
                          />
                        )}
                        {source.state === "active" ? "暂停" : "启用"}
                      </UiButton>
                      <UiButton
                        variant="destructive"
                        size="sm"
                        type="button"
                        onClick={() => remove(source.id)}
                        disabled={busy}
                        className="h-8 gap-1 rounded-lg px-3 text-xs"
                      >
                        <Trash2
                          className="size-3.5"
                          strokeWidth={1.5}
                          aria-hidden="true"
                        />
                        删除
                      </UiButton>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </PanelBody>
    </PanelDialog>
  )
}
