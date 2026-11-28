import { type CheckpointDto, checkpointDtoSchema } from "./checkpoints";
import { mcpStdioRegisterDtoSchema } from "./mcp";
export { checkpointDtoSchema } from "./checkpoints";
export type { CheckpointDto } from "./checkpoints";
import {
  type McpHealthDto,
  type McpRecordDto,
  type McpRegisterDto,
  mcpHealthDtoSchema,
  mcpRecordDtoSchema,
  mcpRegisterDtoSchema,
} from "./mcp";
export {
  mcpRegisterDtoSchema,
  mcpRecordDtoSchema,
  mcpHealthDtoSchema,
} from "./mcp";
export type { McpRegisterDto, McpRecordDto, McpHealthDto } from "./mcp";
import {
  type ProjectContextDto,
  projectContextDtoSchema,
} from "./project-context";
export { projectContextDtoSchema } from "./project-context";
export type { ProjectContextDto } from "./project-context";
import { z } from "zod";
import { dispatcherEventSchema } from "./dispatcher";
import { hostStateSchema } from "./host";
import type { HtmlPreviewResponse } from "./html-preview";
import { type ImageAttachment, imageAttachmentsSchema } from "./images";
import {
  enqueueInputSchema,
  inputQueueSnapshotSchema,
  queuedInputSchema,
} from "./input-queue";
import {
  type ModelAccessRequest,
  type ModelAccessResult,
  modelAccessRequestSchema,
  modelAccessResultSchema,
  providerAttemptSchema,
} from "./model-access";
import {
  type BrowserRequest,
  type BrowserResponse,
  type PluginConfigureInput,
  type PluginHealth,
  type PluginRecord,
  browserRequestSchema,
  browserResponseSchema,
  pluginConfigureInputSchema,
  pluginHealthSchema,
  pluginIdSchema,
  pluginRecordSchema,
} from "./plugins";
import {
  type Project,
  type ProjectId,
  type RemoveProjectInput,
  type SaveProjectInput,
  projectIdSchema,
  projectSchema,
  removeProjectInputSchema,
  saveProjectInputSchema,
} from "./projects";
import {
  type PublishedFileResponse,
  publishedFileIdSchema,
  publishedFileResponseSchema,
} from "./published-files";
import { permissionSchema, sessionIdSchema } from "./schemas/base";
import type { Permission, SessionId } from "./schemas/base";
import { agentEventSchema, errorInfoSchema } from "./schemas/events";
import {
  createSessionInputSchema,
  runInputSchema,
  sessionSnapshotSchema,
  sessionSummarySchema,
} from "./schemas/sessions";
import type {
  CreateSessionInput,
  RunInput,
  SessionSnapshot,
  SessionSummary,
} from "./schemas/sessions";
import { configureInputSchema, publicSettingsSchema } from "./schemas/settings";
import type { ConfigureInput, PublicSettings } from "./schemas/settings";
import {
  type SessionPage,
  type SessionPageRequest,
  sessionPageRequestSchema,
  sessionPageSchema,
} from "./session-page";
import {
  type OutboxItem,
  type Suggestion,
  type Trigger,
  type WorkItem,
  type WorkItemQuery,
  outboxItemSchema,
  suggestionSchema,
  superAgentEventSchema,
  superAgentStateSchema,
  triggerQuerySchema,
  triggerSchema,
  workItemQuerySchema,
  workItemSchema,
} from "./superagent";
import type { WorkspaceDirectoryPage } from "./workspaces";

export const IPC_CHANNELS = Object.freeze({
  request: "forge:request",
  event: "forge:event",
});
export const usageFilterSchema = z
  .object({
    workspace: z.string().optional(),
    days: z.number().int().positive().optional(),
    refreshPrices: z.boolean().optional(),
    models: z.array(z.string().min(1).max(256)).max(256).readonly().optional(),
  })
  .strict()
  .readonly()
  .optional();
export type UsageFilter = z.infer<typeof usageFilterSchema>;

export const usageTokenRatesSchema = z
  .object({
    input: z.number().finite().nonnegative().optional(),
    output: z.number().finite().nonnegative().optional(),
    cacheRead: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .readonly();
export type UsageTokenRates = z.infer<typeof usageTokenRatesSchema>;

export const usageModelPriceSchema = z
  .object({
    providerId: z.string(),
    modelId: z.string(),
    rates: usageTokenRatesSchema,
    contextTiers: z
      .array(
        z
          .object({
            aboveTokens: z.number().finite().nonnegative(),
            rates: usageTokenRatesSchema,
          })
          .strict()
          .readonly(),
      )
      .readonly(),
  })
  .strict()
  .readonly();
export type UsageModelPrice = z.infer<typeof usageModelPriceSchema>;

export const modelUsageStatSchema = z
  .object({
    model: z.string(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    runCount: z.number().int().nonnegative(),
    sessionCount: z.number().int().nonnegative(),
    requestCount: z.number().int().nonnegative().optional(),
    pricedRequestCount: z.number().int().nonnegative().optional(),
    estimatedCostUsd: z.number().finite().nonnegative().optional(),
    /** Included in estimatedCostUsd; historical totals at base rates, not request tiers. */
    aggregateEstimatedCostUsd: z.number().finite().nonnegative().optional(),
    costIncomplete: z.boolean().optional(),
  })
  .strict()
  .readonly();
export type ModelUsageStat = z.infer<typeof modelUsageStatSchema>;

export const dailyUsageStatSchema = z
  .object({
    date: z.string(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    runCount: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().finite().nonnegative().optional(),
    aggregateEstimatedCostUsd: z.number().finite().nonnegative().optional(),
    costIncomplete: z.boolean().optional(),
  })
  .strict()
  .readonly();
export type DailyUsageStat = z.infer<typeof dailyUsageStatSchema>;

export const sessionUsageStatSchema = z
  .object({
    sessionId: sessionIdSchema,
    title: z.string(),
    workspace: z.string(),
    model: z.string(),
    updatedAt: z.string(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    runCount: z.number().int().nonnegative(),
  })
  .strict()
  .readonly();
export type SessionUsageStat = z.infer<typeof sessionUsageStatSchema>;

export const routeUsageStatSchema = z
  .object({
    groupId: z.string().optional(),
    sourceId: z.string(),
    credentialId: z.string().optional(),
    model: z.string(),
    apiMode: z.string(),
    attempts: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    unknownUsage: z.number().int().nonnegative(),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  })
  .strict()
  .readonly();
export const usageRequestSchema = providerAttemptSchema
  .unwrap()
  .extend({
    id: z.string(),
    sessionId: sessionIdSchema,
    sessionTitle: z.string(),
    workspace: z.string(),
    turn: z.number().int().positive().optional(),
    step: z.number().int().positive().optional(),
    outcome: z.enum(["started", "succeeded", "failed", "unknown"]),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    durationMs: z.number().nonnegative().optional(),
    tokensPerSecond: z.number().finite().nonnegative().optional(),
    estimatedCostUsd: z.number().finite().nonnegative().optional(),
  })
  .readonly();
export type UsageRequest = z.infer<typeof usageRequestSchema>;

export const usagePricingStatusSchema = z
  .object({
    state: z.enum(["ready", "stale", "unavailable"]),
    fetchedAt: z.string().datetime().optional(),
  })
  .strict()
  .readonly();
export type UsagePricingStatus = z.infer<typeof usagePricingStatusSchema>;

export const usageStatsDtoSchema = z
  .object({
    totalPromptTokens: z.number().int().nonnegative(),
    totalCompletionTokens: z.number().int().nonnegative(),
    totalCachedTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    totalRuns: z.number().int().nonnegative(),
    // Known-sample rate, not cached tokens divided by all billed input. When
    // cacheInputTokens is zero this legacy numeric field is only a placeholder.
    averageCacheRate: z.number().min(0).max(1),
    cacheInputTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cachePartial: z.boolean().optional(),
    models: z.array(modelUsageStatSchema).readonly(),
    daily: z.array(dailyUsageStatSchema).readonly(),
    topSessions: z.array(sessionUsageStatSchema).readonly(),
    routes: z.array(routeUsageStatSchema).readonly().optional(),
    requests: z.array(usageRequestSchema).readonly().optional(),
    pricing: usagePricingStatusSchema.optional(),
    modelPrices: z
      .record(z.string(), usageModelPriceSchema)
      .readonly()
      .optional(),
  })
  .strict()
  .readonly();
export type UsageStatsDto = z.infer<typeof usageStatsDtoSchema>;
export const workspaceFileEntryDtoSchema = z
  .object({
    name: z.string().min(1).max(255),
    path: z.string().min(1).max(4096),
    kind: z.enum(["directory", "file"]),
    sizeBytes: z.number().int().nonnegative().optional(),
    updatedAt: z.string().datetime().optional(),
  })
  .strict()
  .readonly();
export type WorkspaceFileEntryDto = z.infer<typeof workspaceFileEntryDtoSchema>;
export const workspaceDirectoryListingDtoSchema = z
  .object({
    workspace: z.string().min(1).max(4096),
    path: z.string().min(1).max(4096),
    parentPath: z.string().min(1).max(4096).nullable(),
    entries: z.array(workspaceFileEntryDtoSchema).max(500).readonly(),
    truncated: z.boolean(),
  })
  .strict()
  .readonly();
export type WorkspaceDirectoryListingDto = z.infer<
  typeof workspaceDirectoryListingDtoSchema
>;
export const workspaceFilePreviewDtoSchema = z
  .object({
    path: z.string().min(1).max(4096),
    sizeBytes: z.number().int().nonnegative(),
    content: z.string().max(131072),
    truncated: z.boolean(),
    binary: z.boolean(),
  })
  .strict()
  .readonly();
export type WorkspaceFilePreviewDto = z.infer<
  typeof workspaceFilePreviewDtoSchema
>;
export const externalUrlSchema = z
  .string()
  .max(4096)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !!url.hostname &&
        !url.username &&
        !url.password &&
        !Array.from(value).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })
      );
    } catch {
      return false;
    }
  }, "Expected HTTP(S) URL without credentials or control characters");
export const runIdSchema = z.string().uuid().brand<"RunId">();
export type RunId = z.infer<typeof runIdSchema>;
export const runHandleSchema = z
  .object({ runId: runIdSchema, sessionId: sessionIdSchema })
  .strict()
  .readonly();
export type RunHandle = z.infer<typeof runHandleSchema>;
const requestBase = { id: z.string().uuid() };
export const rpcRequestSchema = z
  .discriminatedUnion("method", [
    z.object({ ...requestBase, method: z.literal("getHostState") }).strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("enqueueInput"),
        input: enqueueInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listInputs"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("cancelInput"),
        sessionId: sessionIdSchema,
        inputId: z.string().uuid(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("pauseInputs"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("resumeInputs"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z.object({ ...requestBase, method: z.literal("getSettings") }).strict(),
    z
      .object({ ...requestBase, method: z.literal("getSuperAgentState") })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listSuperAgentTriggers"),
        query: triggerQuerySchema.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listWorkItems"),
        query: workItemQuerySchema.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getWorkItem"),
        workId: z.string().min(1),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("stopWorkItem"),
        workId: z.string().min(1),
        reason: z.string(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("resumeWorkItem"),
        workId: z.string().min(1),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listSuggestions"),
        state: suggestionSchema.unwrap().shape.state.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("decideSuggestion"),
        suggestionId: z.string().min(1),
        accept: z.boolean(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listOutbox"),
        state: outboxItemSchema.unwrap().options[0].shape.state.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("decideOutbox"),
        outboxId: z.string().min(1),
        approve: z.boolean(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("updateSettings"),
        input: configureInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listModels"),
        sourceId: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,31}$/)
          .optional(),
        refresh: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("modelAccess"),
        input: modelAccessRequestSchema,
      })
      .strict(),
    z.object({ ...requestBase, method: z.literal("listSessions") }).strict(),
    z.object({ ...requestBase, method: z.literal("listProjects") }).strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getProject"),
        projectId: projectIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("saveProject"),
        input: saveProjectInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("removeProject"),
        input: removeProjectInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getDispatcherSession"),
        workspace: z.string().min(1).max(4096).optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("createSession"),
        input: createSessionInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getSession"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getSessionPage"),
        sessionId: sessionIdSchema,
        page: sessionPageRequestSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getPublishedFile"),
        sessionId: sessionIdSchema,
        fileId: publishedFileIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("compactSession"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("forkSession"),
        sessionId: sessionIdSchema,
        boundary: z.number().int().nonnegative().optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("renameSession"),
        sessionId: sessionIdSchema,
        title: z.string().trim().min(1).max(256),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("archiveSession"),
        sessionId: sessionIdSchema,
        archived: z.boolean(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getDiagnostics"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getProjectContext"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z.object({ ...requestBase, method: z.literal("listMcpServers") }).strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("registerMcpServer"),
        input: mcpRegisterDtoSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("setMcpEnabled"),
        serverId: mcpStdioRegisterDtoSchema.unwrap().shape.id,
        enabled: z.boolean(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("removeMcpServer"),
        serverId: mcpStdioRegisterDtoSchema.unwrap().shape.id,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getMcpHealth"),
        serverId: mcpStdioRegisterDtoSchema.unwrap().shape.id,
      })
      .strict(),
    z.object({ ...requestBase, method: z.literal("listPlugins") }).strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("configurePlugin"),
        input: pluginConfigureInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("checkPlugin"),
        pluginId: pluginIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("browser"),
        input: browserRequestSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listCheckpoints"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getCheckpointDiff"),
        sessionId: sessionIdSchema,
        checkpointId: z.string().uuid(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("restoreCheckpoint"),
        sessionId: sessionIdSchema,
        checkpointId: z.string().uuid(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("openExternal"),
        url: externalUrlSchema,
      })
      .strict(),
    z.object({ ...requestBase, method: z.literal("chooseWorkspace") }).strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("savePublishedFile"),
        sessionId: sessionIdSchema,
        fileId: publishedFileIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("exportSession"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("cancelSession"),
        sessionId: sessionIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("startRun"),
        input: runInputSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("cancelRun"),
        wait: z.boolean().optional(),
        runId: runIdSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("setRunPermission"),
        runId: runIdSchema,
        permission: permissionSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("steerRun"),
        runId: runIdSchema,
        prompt: z.string().trim().max(1000000),
        images: imageAttachmentsSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("answerApproval"),
        runId: runIdSchema,
        approvalId: z.string().uuid(),
        approved: z.boolean(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("getUsageStats"),
        filter: usageFilterSchema,
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("listWorkspaceEntries"),
        sessionId: sessionIdSchema,
        path: z.string().min(1).max(4096).optional(),
      })
      .strict(),
    z
      .object({
        ...requestBase,
        method: z.literal("readWorkspaceFile"),
        sessionId: sessionIdSchema,
        path: z.string().min(1).max(4096),
      })
      .strict(),
  ])
  .readonly();
export type RpcRequest = z.infer<typeof rpcRequestSchema>;
export const workerRequestSchema = rpcRequestSchema.refine(
  (request) =>
    request.method !== "chooseWorkspace" &&
    request.method !== "openExternal" &&
    request.method !== "exportSession" &&
    request.method !== "savePublishedFile",
  "Workspace chooser is main-process only",
);
export type WorkerRequest = Exclude<
  RpcRequest,
  {
    readonly method:
      | "chooseWorkspace"
      | "openExternal"
      | "exportSession"
      | "savePublishedFile";
  }
>;
const success = <M extends RpcRequest["method"], S extends z.ZodTypeAny>(
  method: M,
  result: S,
) =>
  z
    .object({
      id: requestBase.id,
      ok: z.literal(true),
      method: z.literal(method),
      result,
    })
    .strict()
    .readonly();
export const rpcResponseSchema = z.union([
  success("getSuperAgentState", superAgentStateSchema),
  success("listSuperAgentTriggers", z.array(triggerSchema).readonly()),
  success("listWorkItems", z.array(workItemSchema).readonly()),
  success("getWorkItem", workItemSchema),
  success("stopWorkItem", workItemSchema),
  success("resumeWorkItem", workItemSchema),
  success("listSuggestions", z.array(suggestionSchema).readonly()),
  success("decideSuggestion", suggestionSchema),
  success("listOutbox", z.array(outboxItemSchema).readonly()),
  success("decideOutbox", outboxItemSchema),
  success("getHostState", hostStateSchema),
  success("getSettings", publicSettingsSchema),
  success("updateSettings", publicSettingsSchema),
  success("listModels", z.array(z.string().min(1).max(256)).readonly()),
  success("modelAccess", modelAccessResultSchema),
  success("listSessions", z.array(sessionSummarySchema).readonly()),
  success("listProjects", z.array(projectSchema).readonly()),
  success("getProject", projectSchema),
  success("saveProject", projectSchema),
  success("removeProject", projectSchema),
  success("enqueueInput", queuedInputSchema),
  success("listInputs", inputQueueSnapshotSchema),
  success("cancelInput", z.boolean()),
  success("pauseInputs", inputQueueSnapshotSchema),
  success("resumeInputs", inputQueueSnapshotSchema),
  success("getDispatcherSession", sessionSnapshotSchema),
  success("createSession", sessionSnapshotSchema),
  success("getSession", sessionSnapshotSchema),
  success("getSessionPage", sessionPageSchema),
  success("getPublishedFile", publishedFileResponseSchema),
  success("compactSession", sessionSnapshotSchema),
  success("forkSession", sessionSnapshotSchema),
  success("renameSession", sessionSnapshotSchema),
  success("archiveSession", sessionSnapshotSchema),
  success(
    "getDiagnostics",
    z
      .object({
        transcriptChars: z.number().int().nonnegative(),
        projectedChars: z.number().int().nonnegative(),
        messageCount: z.number().int().nonnegative(),
        summaryFallback: z.boolean(),
      })
      .strict()
      .readonly(),
  ),
  success("getProjectContext", projectContextDtoSchema),
  success("listMcpServers", z.array(mcpRecordDtoSchema).max(32).readonly()),
  success("registerMcpServer", mcpRecordDtoSchema),
  success("setMcpEnabled", z.null()),
  success("removeMcpServer", z.null()),
  success("getMcpHealth", mcpHealthDtoSchema),
  success("listPlugins", z.array(pluginRecordSchema).max(64).readonly()),
  success("configurePlugin", pluginRecordSchema),
  success("checkPlugin", pluginHealthSchema),
  success("browser", browserResponseSchema),
  success(
    "listCheckpoints",
    z.array(checkpointDtoSchema).max(10000).readonly(),
  ),
  success("getCheckpointDiff", z.string().max(262144)),
  success("restoreCheckpoint", sessionSnapshotSchema),
  success("openExternal", z.null()),
  success("chooseWorkspace", z.string().min(1).max(4096).nullable()),
  success("exportSession", z.boolean()),
  success("savePublishedFile", z.boolean()),
  success("cancelSession", z.boolean()),
  success("startRun", runHandleSchema),
  success("cancelRun", z.null()),
  success("setRunPermission", permissionSchema),
  success("steerRun", z.null()),
  success("answerApproval", z.null()),
  success("getUsageStats", usageStatsDtoSchema),
  success("listWorkspaceEntries", workspaceDirectoryListingDtoSchema),
  success("readWorkspaceFile", workspaceFilePreviewDtoSchema),
  z
    .object({
      id: requestBase.id,
      ok: z.literal(false),
      method: z.enum([
        "getSuperAgentState",
        "listSuperAgentTriggers",
        "listWorkItems",
        "getWorkItem",
        "stopWorkItem",
        "resumeWorkItem",
        "listSuggestions",
        "decideSuggestion",
        "listOutbox",
        "decideOutbox",
        "getHostState",
        "getSettings",
        "updateSettings",
        "listModels",
        "modelAccess",
        "listSessions",
        "listProjects",
        "getProject",
        "saveProject",
        "removeProject",
        "enqueueInput",
        "listInputs",
        "cancelInput",
        "pauseInputs",
        "resumeInputs",
        "getDispatcherSession",
        "createSession",
        "getSession",
        "getSessionPage",
        "getPublishedFile",
        "compactSession",
        "forkSession",
        "renameSession",
        "archiveSession",
        "getDiagnostics",
        "getProjectContext",
        "listMcpServers",
        "registerMcpServer",
        "setMcpEnabled",
        "removeMcpServer",
        "getMcpHealth",
        "listPlugins",
        "configurePlugin",
        "checkPlugin",
        "browser",
        "listCheckpoints",
        "getCheckpointDiff",
        "restoreCheckpoint",
        "openExternal",
        "chooseWorkspace",
        "exportSession",
        "savePublishedFile",
        "cancelSession",
        "startRun",
        "cancelRun",
        "setRunPermission",
        "steerRun",
        "answerApproval",
        "getUsageStats",
        "listWorkspaceEntries",
        "readWorkspaceFile",
      ]),
      error: errorInfoSchema,
    })
    .strict()
    .readonly(),
]);
export type RpcResponse = z.infer<typeof rpcResponseSchema>;
export const runEventSchema = z
  .object({ runId: runIdSchema, event: agentEventSchema })
  .strict()
  .readonly();
export type RunEvent = z.infer<typeof runEventSchema>;
export const hostEventSchema = z.union([
  runEventSchema,
  superAgentEventSchema,
  dispatcherEventSchema,
]);
export type HostEvent = z.infer<typeof hostEventSchema>;
export const workerMessageSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("ready") }).strict(),
    z
      .object({ kind: z.literal("response"), response: rpcResponseSchema })
      .strict(),
    z.object({ kind: z.literal("event"), data: hostEventSchema }).strict(),
  ])
  .readonly();
export type WorkerMessage = z.infer<typeof workerMessageSchema>;

export interface ForgeBridge {
  getHostState?(): Promise<import("./host").HostState>;
  getSuperAgentState?(): Promise<z.infer<typeof superAgentStateSchema>>;
  listSuperAgentTriggers?(
    query?: z.infer<typeof triggerQuerySchema>,
  ): Promise<readonly Trigger[]>;
  listWorkItems?(query?: WorkItemQuery): Promise<readonly WorkItem[]>;
  getWorkItem?(workId: string): Promise<WorkItem>;
  stopWorkItem?(workId: string, reason: string): Promise<WorkItem>;
  resumeWorkItem?(workId: string): Promise<WorkItem>;
  listSuggestions?(state?: Suggestion["state"]): Promise<readonly Suggestion[]>;
  decideSuggestion?(suggestionId: string, accept: boolean): Promise<Suggestion>;
  listOutbox?(state?: OutboxItem["state"]): Promise<readonly OutboxItem[]>;
  decideOutbox?(outboxId: string, approve: boolean): Promise<OutboxItem>;
  readonly inputQueue?: import("./input-queue").InputQueueService;
  /** Web launch-workspace policy; absent on desktop and older hosts. */
  readonly restrictWorkspace?: boolean;
  getSettings(): Promise<PublicSettings>;
  updateSettings(input: ConfigureInput): Promise<PublicSettings>;
  listModels(sourceId?: string, refresh?: boolean): Promise<readonly string[]>;
  modelAccess?(input: ModelAccessRequest): Promise<ModelAccessResult>;
  listSessions(): Promise<readonly SessionSummary[]>;
  listProjects?(): Promise<readonly Project[]>;
  getProject?(projectId: ProjectId): Promise<Project>;
  saveProject?(input: SaveProjectInput): Promise<Project>;
  removeProject?(input: RemoveProjectInput): Promise<Project>;
  getDispatcherSession?(workspace?: string): Promise<SessionSnapshot>;
  createSession(input: CreateSessionInput): Promise<SessionSnapshot>;
  getSession(sessionId: SessionId): Promise<SessionSnapshot>;
  /** Paged Web transcript read; absent on older bridges and CLI-only services. */
  getSessionPage?(
    sessionId: SessionId,
    page?: SessionPageRequest,
  ): Promise<SessionPage>;
  getPublishedFile(
    sessionId: SessionId,
    fileId: string,
  ): Promise<PublishedFileResponse>;
  compactSession(sessionId: SessionId): Promise<SessionSnapshot>;
  forkSession(
    sessionId: SessionId,
    boundary?: number,
  ): Promise<SessionSnapshot>;
  renameSession(sessionId: SessionId, title: string): Promise<SessionSnapshot>;
  archiveSession(
    sessionId: SessionId,
    archived: boolean,
  ): Promise<SessionSnapshot>;
  getDiagnostics(sessionId: SessionId): Promise<{
    transcriptChars: number;
    projectedChars: number;
    messageCount: number;
    summaryFallback: boolean;
  }>;
  getUsageStats?(filter?: UsageFilter): Promise<UsageStatsDto>;
  getProjectContext(sessionId: SessionId): Promise<ProjectContextDto>;
  listMcpServers(): Promise<readonly McpRecordDto[]>;
  registerMcpServer(input: McpRegisterDto): Promise<McpRecordDto>;
  setMcpEnabled(serverId: string, enabled: boolean): Promise<void>;
  removeMcpServer(serverId: string): Promise<void>;
  getMcpHealth(serverId: string): Promise<McpHealthDto>;
  /** Required on the bridge so every client can render the plugin list explicitly. */
  listPlugins(): Promise<readonly PluginRecord[]>;
  configurePlugin(input: PluginConfigureInput): Promise<PluginRecord>;
  checkPlugin(pluginId: string): Promise<PluginHealth>;
  /** Human RPC only; plugin hosts still enforce the run's readonly permission. */
  browser(input: BrowserRequest): Promise<BrowserResponse>;
  listCheckpoints(sessionId: SessionId): Promise<readonly CheckpointDto[]>;
  getCheckpointDiff(
    sessionId: SessionId,
    checkpointId: string,
  ): Promise<string>;
  restoreCheckpoint(
    sessionId: SessionId,
    checkpointId: string,
  ): Promise<SessionSnapshot>;
  listWorkspaceEntries?(
    sessionId: SessionId,
    path?: string,
  ): Promise<WorkspaceDirectoryListingDto>;
  readWorkspaceFile?(
    sessionId: SessionId,
    path: string,
  ): Promise<WorkspaceFilePreviewDto>;
  openExternal(url: string): Promise<void>;
  chooseWorkspace(): Promise<string | null>;
  /** Web-only server directory browser; absent on fixed-workspace and desktop hosts. */
  browseWorkspaces?(path?: string): Promise<WorkspaceDirectoryPage>;
  exportSession(sessionId: SessionId): Promise<boolean>;
  cancelSession(sessionId: SessionId): Promise<boolean>;
  startRun(input: RunInput): Promise<RunHandle>;
  cancelRun(runId: RunId): Promise<void>;
  setRunPermission(runId: RunId, permission: Permission): Promise<Permission>;
  steerRun(
    runId: RunId,
    prompt: string,
    images?: readonly ImageAttachment[],
  ): Promise<void>;
  answerApproval(
    runId: RunId,
    approvalId: string,
    approved: boolean,
  ): Promise<void>;
  onEvent(listener: (event: HostEvent) => void): () => void;
  /**
   * Web-only sandboxed HTML preview. Absent on hosts without an authenticated
   * preview endpoint (the desktop bridge), so callers must probe for it.
   */
  previewHtml?(html: string): Promise<HtmlPreviewResponse>;
  previewFile?(path: string): Promise<HtmlPreviewResponse>;
  /** Desktop native save dialog. No renderer-chosen output path or content. */
  savePublishedFile?(sessionId: SessionId, fileId: string): Promise<boolean>;
}

declare global {
  interface Window {
    readonly forge: ForgeBridge;
  }
}
