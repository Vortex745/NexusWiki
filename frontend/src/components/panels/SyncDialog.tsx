import { Button as UiButton } from "@/components/ui/Button"
import { Alert } from "@/components/arc/alert/alert"
import { Input } from "@/components/arc/input/input"
import { PanelBody, PanelDialog } from "../ui/Dialog"
import { useCallback, useState } from "react"
import { useQuery } from "@tanstack/react-query"

import { Select } from "../ui/Controls"
import {
  createSyncSource,
  deleteSyncSource,
  fetchSyncSources,
  runSyncSource,
  updateSyncSource,
  type SyncDataSourcePayload,
  type SyncRunReportPayload,
} from "../../lib/api"

/**
 * Ticket 39 (SYNC-01A): the administrator URL/sitemap sync data-source panel
 * for ONE knowledge base. Define a resource with an interval choice, pause or
 * resume it, run ONE safe manual sync (per-page report: submitted /
 * unchanged / failed), and delete a source. Interval scheduling itself is
 * ticket 40 — the choice is stored and shown here.
 */

const INTERVALS = [
  { id: "manual", label: "手动" },
  { id: "1h", label: "每小时" },
  { id: "6h", label: "每 6 小时" },
  { id: "24h", label: "每 24 小时" },
] as const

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
  const [actionError, setActionError] = useState<string | null>(null)
  const [lastReport, setLastReport] = useState<SyncRunReportPayload | null>(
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
    setActionError(null)
    runSyncSource(id)
      .then((report) => {
        setLastReport(report)
        refresh()
      })
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步执行失败"),
      )
      .finally(() => setBusy(false))
  }

  const toggleState = (source: SyncDataSourcePayload) => {
    if (busy) return
    setBusy(true)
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
    deleteSyncSource(id)
      .then(refresh)
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : "同步源删除失败"),
      )
      .finally(() => setBusy(false))
  }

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
          <Alert tone="danger" title="发生错误" className="border p-3">
            {error}
          </Alert>
        ) : null}

        <section className="rounded-[14px] border border-line p-3">
          <p className="text-[10px] font-medium text-faint">
            新建数据源（URL 或 sitemap，绑定本知识库）
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Select
              value={kind}
              onChange={(event) =>
                setKind(event.target.value as "url" | "sitemap")
              }
              aria-label="资源类型"
              wrapperClassName="flex-none w-32"
            >
              <option value="url">URL</option>
              <option value="sitemap">Sitemap</option>
            </Select>
            <Input
              value={uri}
              onChange={(event) => setUri(event.target.value)}
              placeholder="https://example.com/policy 或 https://example.com/sitemap.xml"
              maxLength={2000}
              aria-label="资源地址"
              className="h-9 min-w-0 flex-1 border px-2.5"
            />
            <Select
              value={interval}
              onChange={(event) => setInterval(event.target.value)}
              aria-label="同步间隔"
              wrapperClassName="flex-none w-36"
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
              className="inline-flex h-9 flex-none items-center px-3 active:scale-[0.98] disabled:opacity-50"
            >
              创建
            </UiButton>
          </div>
          <p className="mt-1.5 text-[10px] text-faint/60">
            同步复用与导入一致的安全抓取（内网拒绝 / 重定向校验 /
            大小上限），内容经正常摄取流程入库；内容未变化时不会产生新版本。
          </p>
        </section>

        {lastReport ? (
          <section className="rounded-[14px] border border-line p-3">
            <p className="text-[10px] font-medium text-faint">
              最近一次同步报告
            </p>
            <ul className="mt-1.5 flex flex-col gap-0.5">
              {lastReport.pages.map((page) => (
                <li key={page.uri} className="text-xs">
                  <span
                    className={
                      page.status === "failed"
                        ? "font-mono text-[10px] text-danger"
                        : page.status === "unchanged"
                          ? "font-mono text-[10px] text-faint/70"
                          : "font-mono text-[10px] text-brand"
                    }
                  >
                    {page.status}
                  </span>{" "}
                  <span className="truncate">{page.uri}</span>
                  {page.detail ? (
                    <span className="text-[10px] text-faint/60">
                      {" "}
                      — {page.detail}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            {lastReport.truncated ? (
              <p className="mt-1 text-[10px] text-warning">
                本次同步窗口已截断（页面数超过单次上限），其余页面将在后续同步处理。
              </p>
            ) : null}
          </section>
        ) : null}

        <section className="rounded-[14px] border border-line p-3">
          <p className="text-[10px] font-medium text-faint">
            数据源列表
          </p>
          {sources.length === 0 ? (
            <p className="mt-2 text-xs text-faint/70">
              还没有同步数据源。
            </p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {sources.map((source) => (
                <li
                  key={source.id}
                  className="rounded-md border border-line bg-surface px-2.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={
                        source.state === "active"
                          ? "rounded bg-brand-subtle px-1 text-[10px] text-brand"
                          : "rounded bg-surface-subtle px-1 text-[10px] text-faint/70"
                      }
                    >
                      {source.state === "active" ? "启用" : "已暂停"}
                    </span>
                    <span className="rounded bg-surface-subtle px-1 text-[10px] text-faint">
                      {source.kind === "url" ? "URL" : "Sitemap"}
                    </span>
                    <span
                      className="truncate font-medium text-ink"
                      title={source.uri}
                    >
                      {source.uri}
                    </span>
                    <span className="font-mono text-[10px] text-faint/60">
                      {INTERVALS.find((entry) => entry.id === source.interval)
                        ?.label ?? source.interval}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-faint/60">
                    {source.lastSyncStatus
                      ? `上次同步：${source.lastSyncAt ?? "—"} · ${source.lastSyncStatus}`
                      : "尚未同步过。"}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <UiButton
                      variant="default"
                      size="sm"
                      type="button"
                      onClick={() => runOnce(source.id)}
                      disabled={busy || source.state !== "active"}
                      className="px-1.5 py-0.5 disabled:opacity-50"
                    >
                      立即同步
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => toggleState(source)}
                      disabled={busy}
                      className="px-1.5 py-0.5 disabled:opacity-50"
                    >
                      {source.state === "active" ? "暂停" : "启用"}
                    </UiButton>
                    <UiButton
                      variant="destructive"
                      size="sm"
                      type="button"
                      onClick={() => remove(source.id)}
                      disabled={busy}
                      className="px-1.5 py-0.5 disabled:opacity-50"
                    >
                      删除
                    </UiButton>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </PanelBody>
    </PanelDialog>
  )
}
