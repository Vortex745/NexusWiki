import type OpenAI from "openai"
import { TypeSafeClient } from "@typesafe-ai/sdk"
import type { AppConfig } from "../../config"
import { createOpenAIClient, openaiClientOptions } from "../../clients"
import type { WorkspaceModelProfileStore } from "../../models/workspace_profiles"
import { createRunBudgetedOpenAIClient } from "../../runtime/openai_budget_client"
import type { TracingRuntime } from "../../tracing/contract"
import { normalizeTypeSafeBaseUrl } from "../../typesafe/base_url"
import type {
  PageIndexAdmissionPolicy,
  PageIndexTypeSafeResolver,
  PageIndexTypeSafeTarget,
} from "./admission"
import type { PageIndexChatResolver, PageIndexChatTarget } from "./summarizer"

export interface WorkspacePageIndexChatDeps {
  config: AppConfig
  profiles: WorkspaceModelProfileStore
  tracing?: TracingRuntime
}

export function createWorkspacePageIndexChatResolver(
  deps: WorkspacePageIndexChatDeps
): PageIndexChatResolver {
  const clients = new Map<string, PageIndexChatTarget>()

  const getOrCreate = (
    cacheKey: string,
    apiKey: string,
    baseUrl: string,
    model: string
  ): PageIndexChatTarget => {
    const cached = clients.get(cacheKey)
    if (cached) return cached
    const raw: OpenAI = createOpenAIClient({
      apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...openaiClientOptions(deps.config),
    })
    const client = createRunBudgetedOpenAIClient(raw, deps.tracing)
    const target: PageIndexChatTarget = { client, model }
    clients.set(cacheKey, target)
    return target
  }

  return (tenantId?: string): PageIndexChatTarget | null => {
    const resolvedTenant = tenantId?.trim() || "default"
    if (deps.profiles.isWorkspace(resolvedTenant)) {
      if (!deps.profiles.chatConfigured(resolvedTenant)) {
        return null
      }
      const creds = deps.profiles.credentials(resolvedTenant, "chat")
      if (!creds.apiKey.trim() || !creds.model.trim()) return null
      const key = `${resolvedTenant}\0${creds.baseUrl}\0${creds.model}\0${creds.apiKey}`
      return getOrCreate(key, creds.apiKey, creds.baseUrl, creds.model)
    }

    const creds = deps.profiles.credentials(resolvedTenant, "chat")
    const apiKey = creds.apiKey.trim()
    const model = creds.model.trim() || deps.config.openaiChatModel
    if (!apiKey || !model) return null
    const key = `server\0${creds.baseUrl}\0${model}\0${apiKey}`
    return getOrCreate(key, apiKey, creds.baseUrl, model)
  }
}

export function createWorkspacePageIndexTypeSafeResolver(
  deps: Pick<WorkspacePageIndexChatDeps, "config" | "profiles">
): PageIndexTypeSafeResolver {
  const clients = new Map<string, PageIndexTypeSafeTarget>()

  const getOrCreate = (
    cacheKey: string,
    apiKey: string,
    baseUrl: string,
    model: string
  ): PageIndexTypeSafeTarget => {
    const cached = clients.get(cacheKey)
    if (cached) return cached
    const timeoutMs = deps.config.decisionRequestTimeoutMs ?? 10_000
    const client = new TypeSafeClient({
      apiKey,
      baseURL: normalizeTypeSafeBaseUrl(baseUrl || "https://api.typesafe.ai"),
      defaultModel: model,
      timeout: timeoutMs,
      retry: { maxRetries: 0 },
      compression: false,
    })
    const target: PageIndexTypeSafeTarget = { client, model, timeoutMs }
    clients.set(cacheKey, target)
    return target
  }

  return (tenantId?: string): PageIndexTypeSafeTarget | null => {
    const resolvedTenant = tenantId?.trim() || "default"
    if (deps.profiles.isWorkspace(resolvedTenant)) {
      const enabled =
        deps.profiles.list(resolvedTenant).find((profile) => profile.id === "typesafe")?.enabled ===
        true
      if (!enabled) return null
      const creds = deps.profiles.credentials(resolvedTenant, "typesafe")
      const apiKey = creds.apiKey.trim()
      const model = creds.model.trim() || "jev-latest"
      if (!apiKey) return null
      const key = `${resolvedTenant}\0${creds.baseUrl}\0${model}\0${apiKey}`
      return getOrCreate(key, apiKey, creds.baseUrl, model)
    }

    const creds = deps.profiles.credentials(resolvedTenant, "typesafe")
    const apiKey = creds.apiKey.trim() || deps.config.typesafeApiKey?.trim() || ""
    const baseUrl = creds.baseUrl.trim() || deps.config.typesafeBaseUrl || "https://api.typesafe.ai"
    const model = creds.model.trim() || deps.config.typesafeModel || "jev-latest"
    if (!apiKey) return null
    const key = `server\0${baseUrl}\0${model}\0${apiKey}`
    return getOrCreate(key, apiKey, baseUrl, model)
  }
}

export function pageIndexAdmissionPolicyFromConfig(config: AppConfig): PageIndexAdmissionPolicy {
  return {
    ...(config.pageIndexMinChars !== undefined ? { minChars: config.pageIndexMinChars } : {}),
    ...(config.pageIndexAutoChars !== undefined ? { autoChars: config.pageIndexAutoChars } : {}),
    ...(config.pageIndexMaxTableRatio !== undefined
      ? { maxTableRatio: config.pageIndexMaxTableRatio }
      : {}),
    ...(config.pageIndexAdmissionUseTypeSafe !== undefined
      ? { useTypeSafe: config.pageIndexAdmissionUseTypeSafe }
      : {}),
  }
}
