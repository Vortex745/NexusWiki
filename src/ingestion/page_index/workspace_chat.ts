import type OpenAI from "openai"
import type { AppConfig } from "../../config"
import { createOpenAIClient, openaiClientOptions } from "../../clients"
import type { WorkspaceModelProfileStore } from "../../models/workspace_profiles"
import { createRunBudgetedOpenAIClient } from "../../runtime/openai_budget_client"
import type { TracingRuntime } from "../../tracing/contract"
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
