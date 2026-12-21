import { keepPreviousData, queryOptions } from "@tanstack/react-query"

import {
  fetchAdminOverview,
  fetchAdminTasks,
  fetchAdminTasksOverview,
  fetchAdminUsers,
  type AdminTaskOpFilter,
  type AdminTasksOverview,
  type AdminTasksPage,
  type AdminTaskView,
  type AdminUsersPage,
} from "../adminApi"

export interface AdminUsersParams {
  q?: string
  status: "all" | "active" | "disabled"
  page: number
  pageSize: number
}

export interface AdminTasksParams {
  view: AdminTaskView
  op: AdminTaskOpFilter
  page: number
  pageSize: number
}

export const ADMIN_TASKS_POLL_MS = 10_000

export const adminKeys = {
  all: ["admin"] as const,
  overview: () => [...adminKeys.all, "overview"] as const,
  users: (params: AdminUsersParams) => [...adminKeys.all, "users", params] as const,
}

export const adminTaskKeys = {
  all: ["admin-tasks"] as const,
  overview: () => [...adminTaskKeys.all, "overview"] as const,
  list: (params: AdminTasksParams) => [...adminTaskKeys.all, "list", params] as const,
}

export function adminOverviewQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.overview(),
    queryFn: fetchAdminOverview,
  })
}

export function adminUsersQueryOptions(params: AdminUsersParams) {
  return queryOptions<AdminUsersPage>({
    queryKey: adminKeys.users(params),
    queryFn: () =>
      fetchAdminUsers({
        ...(params.q ? { q: params.q } : {}),
        status: params.status,
        page: params.page,
        pageSize: params.pageSize,
      }),
    placeholderData: keepPreviousData,
  })
}

export function adminTasksOverviewQueryOptions() {
  return queryOptions<AdminTasksOverview>({
    queryKey: adminTaskKeys.overview(),
    queryFn: fetchAdminTasksOverview,
    refetchInterval: ADMIN_TASKS_POLL_MS,
    refetchIntervalInBackground: false,
  })
}

export function adminTasksListQueryOptions(params: AdminTasksParams) {
  return queryOptions<AdminTasksPage>({
    queryKey: adminTaskKeys.list(params),
    queryFn: () => fetchAdminTasks(params),
    placeholderData: keepPreviousData,
    refetchInterval: ADMIN_TASKS_POLL_MS,
    refetchIntervalInBackground: false,
  })
}
