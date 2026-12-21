import { useCallback } from "react"
import { useNavigate, useSearch } from "@tanstack/react-router"

import { Button as UiButton } from "../ui/Button"
import { Icon } from "../ui/Icon"
import { Shield, X } from "../ui/icons"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../arc/tabs/tabs"
import { UserMenu } from "../arc/user-menu/user-menu"
import { useSignedInSession, useSession } from "../../runtime/SessionContext"
import type { AdminSearch } from "../../lib/adminSearch"
import { TaskQueuePanel } from "./TaskQueuePanel"
import { UserDirectory } from "./UserDirectory"
import { UserOverview } from "./UserOverview"

/**
 * AC-02 (admin console), user decision 2026-10-31: the operator's separate
 * back-office interface. Signing in WITH the administrator password lands
 * here directly — this is the app's home view for `session.operator`, not an
 * extra entry inside the chat.
 *
 * The chat workspace stays mounted underneath the route outlet, so
 * 「进入对话」 returns to an untouched chat (layout, scroll, theme, composer)
 * and the sidebar entry switches back. The header carries the account menu,
 * so the operator can sign out without ever visiting the chat. Every API this
 * console calls is rejected server-side for anyone else.
 */
export function AdminConsole() {
  const session = useSignedInSession()
  const { signOut } = useSession()
  const navigate = useNavigate()
  const search = useSearch({ from: "/_shell/admin" })

  // Fullscreen takeover: put focus on the way out, so keyboard users are not
  // dropped into a hidden focus order behind the overlay.
  const focusCloseOnMount = useCallback((node: HTMLButtonElement | null) => {
    node?.focus()
  }, [])

  const activeTab = search.tab === "tasks" ? "tasks" : "users"

  const updateSearch = (next: Partial<AdminSearch>) => {
    void navigate({
      to: "/admin",
      search: (previous) => ({ ...previous, ...next }),
      replace: true,
    })
  }

  const switchTab = (next: string) => {
    const tab = next === "tasks" ? "tasks" : "users"
    void navigate({
      to: "/admin",
      search: (): AdminSearch => (tab === "tasks" ? { tab: "tasks" } : {}),
      replace: true,
    })
  }

  const updateTaskSearch = (next: {
    view?: AdminSearch["view"]
    op?: AdminSearch["op"]
    page?: number
  }) => {
    void navigate({
      to: "/admin",
      search: (previous) => ({
        tab: "tasks" as const,
        view:
          next.view === "dead_letters"
            ? undefined
            : (next.view ?? previous.view),
        op: next.op === "all" ? undefined : (next.op ?? previous.op),
        page:
          next.page === undefined
            ? undefined
            : next.page === 1
              ? undefined
              : next.page,
      }),
      replace: true,
    })
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="后台管理"
      className="fixed inset-0 z-50 flex min-h-0 flex-col bg-canvas"
    >
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line px-4 md:px-6">
        <div className="flex min-w-0 items-center gap-2 text-ink">
          <Icon icon={Shield} className="size-4 flex-none text-faint" />
          <h1 className="truncate text-sm font-semibold">后台管理</h1>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          {session?.displayName ? (
            <UserMenu
              user={{ name: session.displayName, caption: "后台管理员" }}
              showName
              align="end"
              onSignOut={() => signOut()}
            />
          ) : null}
          <UiButton
            ref={focusCloseOnMount}
            variant="outline"
            size="sm"
            type="button"
            onClick={() => void navigate({ to: "/chat" })}
            title="离开后台，进入对话工作区"
          >
            <Icon data-icon="inline-start" icon={X} />
            进入对话
          </UiButton>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-6">
          <Tabs value={activeTab} onValueChange={switchTab}>
            <TabsList aria-label="后台管理模块">
              <TabsTrigger value="users">用户管理</TabsTrigger>
              <TabsTrigger value="tasks">后台任务</TabsTrigger>
            </TabsList>

            {activeTab === "tasks" ? (
              <TabsContent value="tasks" forceMount>
                <TaskQueuePanel
                  view={search.view ?? "dead_letters"}
                  op={search.op ?? "all"}
                  page={search.page ?? 1}
                  onViewChange={(view) => updateTaskSearch({ view })}
                  onOpChange={(op) => updateTaskSearch({ op })}
                  onPageChange={(page) => updateTaskSearch({ page })}
                />
              </TabsContent>
            ) : (
              <TabsContent value="users" forceMount className="flex flex-col gap-6">
                <UserOverview />
                <UserDirectory
                  q={search.q ?? ""}
                  status={search.status ?? "all"}
                  page={search.page ?? 1}
                  onSearchChange={(q) => updateSearch({ q: q || undefined, page: undefined })}
                  onStatusChange={(status) => updateSearch({ status, page: undefined })}
                  onPageChange={(page) => updateSearch({ page: page === 1 ? undefined : page })}
                />
              </TabsContent>
            )}
          </Tabs>
        </div>
      </div>
    </div>
  )
}
