import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createProjectContext } from "../context";
import { createMcpService } from "../mcp";
import { createPluginHost } from "../plugins";
import { createModelProvider, createRouteState } from "../provider";

import {
  type AsyncTaskService,
  type CommandTaskAccess,
  ForgeError,
  type HarnessOptions,
  type HarnessService,
  QueueAdmissionError,
  type SessionId,
  type SessionSnapshot,
  agentEventSchema,
  browserRequestSchema,
  configureInputSchema,
  createSessionInputSchema,
  projectIdSchema,
  removeProjectInputSchema,
  runInputSchema,
  saveProjectInputSchema,
  sessionIdSchema,
  sessionTitleSchema,
  settingsFields,
} from "../shared";

import {
  openHarnessExperienceStore,
  openMemoryStore,
  openModelCatalogStore,
  openProjectStore,
  openPublishedFileStore,
  openSessionStore,
  openSettingsStore,
  openToolHooksStore,
} from "../store";

import { LspServerPool } from "../tools";
import { createAgentWorktreeService } from "./agent-worktrees";
import { openAsyncTaskService } from "./async-tasks";
import { projectSummary } from "./context";
import { createHarnessCheckpoints } from "./harness-checkpoints";
import { compactSessionSnapshot } from "./harness-compaction";
import { openHarnessInputQueue } from "./harness-input-queue";
import { createProviderSelection } from "./harness-provider-selection";
import {
  createPluginPublishers,
  readSessionPublishedFile,
} from "./harness-published-files";
import { createHarnessRun } from "./harness-run";
import {
  createSessionWithProfile,
  forkSessionSnapshot,
  resolveNewSession,
} from "./harness-sessions";
import { createHarnessTitles } from "./harness-titles";
import { createHarnessTools } from "./harness-tools";
import { createModelAccessService } from "./model-access";
import { createModelPricingService } from "./model-pricing";
import { createProjectMemoryPool } from "./project-memory";
import { openRunMemory } from "./run-memory";
import { createSessionWriter } from "./session-writer";
import { createStartupCleanup } from "./startup-cleanup";
import { resolveStateDirectory } from "./state-directory";
import { createTaskService } from "./task-service";
import { createUsageStatsService } from "./usage-stats";
import {
  listWorkspaceDirectory,
  readWorkspaceFilePreview,
} from "./workspace-files";

export const createHarness = async (
  options: HarnessOptions = {},
): Promise<HarnessService> => {
  const directory = resolveStateDirectory(options.stateDir);
  // Startup failures release already-opened resources in reverse order.
  const startup = createStartupCleanup();
  try {
    const store = await openSessionStore(directory);
    // Removing a source must not silently strand sessions pinned to it, so the
    // settings store asks the session store which sessions still reference it.
    const settingsStore = await openSettingsStore(directory, {
      referencedSessions: async (sourceId) =>
        (await store.list())
          .filter((session) => session.providerSourceId === sourceId)
          .map((session) => session.id),
    });
    const runMemory = await openRunMemory(directory);
    const memories = await openMemoryStore(directory);
    startup.defer(() => memories.close());
    const projectStore = await openProjectStore(directory);
    const projectMemories = createProjectMemoryPool(directory, memories);
    startup.defer(() => projectMemories.closeProjectStores());
    const toolHooksStore = await openToolHooksStore(directory);
    // Lazy: ordinary runs neither read nor create the adaptation library.
    let harnessExperiences:
      | ReturnType<typeof openHarnessExperienceStore>
      | undefined;
    const agentWorktrees = createAgentWorktreeService(directory);
    const publishedFiles = await openPublishedFileStore(directory);
    const plugins = await createPluginHost(
      directory,
      createPluginPublishers(publishedFiles),
    );
    startup.defer(() => plugins.dispose());
    const disposal = new AbortController();
    startup.defer(() => disposal.abort());
    const pricing = createModelPricingService({
      cacheDirectory: directory,
      signal: disposal.signal,
    });
    const usageStatsService = createUsageStatsService(store, pricing);
    const mcp = await createMcpService({ home: directory });
    startup.defer(() => mcp.dispose());
    const lspPool = new LspServerPool();
    startup.defer(() => lspPool.dispose());
    // Keep live access and a bounded recent history without retaining disposed tools.
    const taskAccess = new Set<CommandTaskAccess>();
    const recentTaskAccess: CommandTaskAccess[] = [];
    const taskSecrets = new Map<string, { registries: number }>();
    let asyncTasks: Promise<AsyncTaskService> | undefined;
    // Only sessions which actually launch retained async receipts enter this map.
    // Later runs replace the reader so pending commits observe current grants.
    const asyncPermissions = new Map<
      SessionId,
      { read: () => import("../shared").Permission; tasks: number }
    >();
    const getAsyncTasks = () => {
      check();
      asyncTasks ??= openAsyncTaskService({
        directory,
        notify: (request) => inputQueue.notify(request),
      });
      return asyncTasks;
    };
    const getHarnessExperiences = () => {
      harnessExperiences ??= openHarnessExperienceStore(directory);
      return harnessExperiences;
    };
    const { defaultSourceId, rememberSource, queueProviderBinding } =
      createProviderSelection(settingsStore);
    const { buildTools, buildProbeTools } = createHarnessTools({
      directory,
      options,
      plugins,
      publishedFiles,
      projectMemories,
      projectStore,
      store,
      getAsyncTasks,
      asyncPermissions,
      mcp,
      lspPool,
      taskAccess,
      recentTaskAccess,
      taskSecrets,
    });
    const checkpoints = createHarnessCheckpoints(store, directory);
    const catalogStore = await openModelCatalogStore(directory);
    const routeState = createRouteState();
    const modelAccess = createModelAccessService({
      settingsStore,
      catalogStore,
      providerFactory: options.providerFactory ?? createModelProvider,
      signal: disposal.signal,
    });
    startup.defer(() => modelAccess.dispose());
    const active = new Map<SessionId, Promise<SessionSnapshot>>();
    const controls = new Map<
      SessionId,
      { controller: AbortController; work: Promise<unknown> }
    >();
    const track = (
      id: SessionId,
      controller: AbortController,
      work: Promise<unknown>,
    ) => {
      const owned = { controller, work };
      controls.set(id, owned);
      void work
        .finally(() => {
          if (controls.get(id) === owned) controls.delete(id);
        })
        .catch(() => undefined);
    };
    const {
      stopTitle,
      startTitle,
      pending: pendingTitles,
    } = createHarnessTitles(store);
    let disposed = false;
    let closing: Promise<void> | undefined;
    const check = (): void => {
      if (disposed) throw new ForgeError("cancelled", "Harness is disposed.");
    };
    const mutate = async (
      id: SessionId,
      fn: (s: SessionSnapshot) => Promise<SessionSnapshot>,
    ): Promise<SessionSnapshot> => {
      check();
      await stopTitle(id);
      const release = await store.acquire(sessionIdSchema.parse(id));
      try {
        const writer = createSessionWriter(store, id);
        const next = await fn(await writer.read());
        await writer.save(next);
        return next;
      } finally {
        await release();
      }
    };
    // Model listings share source defaulting, disposal-aware signals and the
    // post-resolution disposed check.
    const listingProvider = async (
      signal: AbortSignal | undefined,
      requestedSourceId: string | undefined,
    ) => {
      check();
      const sourceId = await defaultSourceId(requestedSourceId);
      const requestSignal = AbortSignal.any(
        signal ? [signal, disposal.signal] : [disposal.signal],
      );
      const { provider } = await modelAccess.resolveProvider(
        sourceId,
        undefined,
        requestSignal,
      );
      check();
      return { provider, requestSignal };
    };
    const runSession = createHarnessRun({
      canReadSession: options.canReadSession,
      store,
      settingsStore,
      modelAccess,
      routeState,
      queueProviderBinding,
      rememberSource,
      buildTools,
      buildProbeTools,
      stopTitle,
      startTitle,
      runMemory,
      toolHooksStore,
      agentWorktrees,
      getHarnessExperiences,
      asyncPermissions,
      track,
      active,
    });
    const inputQueue = await openHarnessInputQueue({
      directory,
      store,
      settingsStore,
      controls,
      check,
      queueProviderBinding,
    });
    startup.defer(() => inputQueue.dispose());
    const taskService = createTaskService({
      store,
      commands: () => [...taskAccess, ...recentTaskAccess],
      owns: (id) => controls.has(id),
      cancel: async (id) => {
        check();
        const owned = controls.get(id);
        if (!owned) return false;
        owned.controller.abort();
        await Promise.allSettled([owned.work]);
        return true;
      },
      redact: (text) => {
        let result = text;
        for (const secret of taskSecrets.keys())
          result = result.split(secret).join("[REDACTED]");
        return result;
      },
    });
    // Existing receipts are recovered at host startup, not as a side effect of a
    // model's readonly query. Never create this service for hosts which never use it.
    startup.defer(async () => {
      if (asyncTasks) await (await asyncTasks).dispose();
    });
    try {
      await stat(join(directory, "async-tasks"));
      await getAsyncTasks();
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
      )
        throw error;
    }
    const management = new Set<Promise<unknown>>();
    const trackManagement = <T>(work: Promise<T>): Promise<T> => {
      management.add(work);
      void work.finally(() => management.delete(work)).catch(() => undefined);
      return work;
    };
    return {
      inputQueue,
      tasks: {
        listTasks: (...args) => {
          check();
          return taskService.listTasks(...args);
        },
        getTask: (...args) => {
          check();
          return taskService.getTask(...args);
        },
        stopTask: (...args) => {
          check();
          return taskService.stopTask(...args);
        },
      },
      async cancelSession(rawId) {
        const id = sessionIdSchema.parse(rawId);
        const owned = controls.get(id);
        owned?.controller.abort();
        let stoppedTask = false;
        try {
          if (asyncTasks)
            stoppedTask = await (await asyncTasks).cancelSession(id);
        } finally {
          await Promise.allSettled([owned?.work]);
        }
        return !!owned || stoppedTask;
      },
      compactSession(rawId, callerSignal) {
        check();
        const id = sessionIdSchema.parse(rawId);
        if (controls.has(id))
          return Promise.reject(
            new ForgeError("busy", "Session has an owned operation"),
          );
        const controller = new AbortController();
        const work = mutate(id, async (s) => {
          const signal = AbortSignal.any([
            disposal.signal,
            controller.signal,
            ...(callerSignal ? [callerSignal] : []),
          ]);
          return compactSessionSnapshot(
            { settingsStore, modelAccess, routeState },
            id,
            s,
            signal,
          );
        });
        track(id, controller, work);
        return work;
      },
      async forkSession(id, boundary) {
        check();
        await stopTitle(id);
        const release = await store.acquire(sessionIdSchema.parse(id));
        try {
          return await forkSessionSnapshot(store, id, boundary);
        } finally {
          await release();
        }
      },
      renameSession(id, title) {
        return mutate(id, async (s) => ({
          ...s,
          title: sessionTitleSchema.parse(title),
          titleSource: "user",
        }));
      },
      archiveSession(id, archived) {
        return mutate(id, async (s) => {
          if (archived) {
            const tasks = await getAsyncTasks();
            await tasks.cancelSession(id);
            await tasks.reapSession(id);
          }
          return { ...s, archived };
        });
      },
      appendSessionEvent(id, event) {
        return mutate(id, async (s) => {
          const parsed = agentEventSchema.parse(event);
          if (parsed.sessionId !== s.id)
            throw new ForgeError(
              "invalid_input",
              "Event sessionId does not match target session.",
            );
          const stamped =
            parsed.type === "dispatcher_notice" &&
            parsed.notice.messageIndex === undefined
              ? {
                  ...parsed,
                  notice: {
                    ...parsed.notice,
                    messageIndex: s.messages.length,
                  },
                }
              : parsed;
          const now = new Date().toISOString();
          return {
            ...s,
            updatedAt: now > s.updatedAt ? now : s.updatedAt,
            events: [...s.events, stamped],
          };
        });
      },
      async getDiagnostics(id) {
        check();
        const s = await store.get(sessionIdSchema.parse(id));
        return {
          transcriptChars: JSON.stringify(s.messages).length,
          projectedChars: JSON.stringify(projectSummary(s)).length,
          messageCount: s.messages.length,
          summaryFallback: s.contextSummary?.fallback ?? false,
        };
      },
      async getProjectContext(id) {
        check();
        const s = await store.get(id);
        const ctx = await createProjectContext(s.workspace, {
          protectedRoots: [directory],
        });
        try {
          await ctx.refresh();
          return ctx.getCatalog();
        } finally {
          await ctx.dispose();
        }
      },
      listMcpServers() {
        check();
        return trackManagement(mcp.list());
      },
      registerMcpServer(input) {
        check();
        return trackManagement(mcp.register(input));
      },
      async setMcpEnabled(id, enabled) {
        check();
        return trackManagement(mcp.setEnabled(id, enabled));
      },
      async removeMcpServer(id) {
        check();
        return trackManagement(mcp.remove(id));
      },
      getMcpHealth(id) {
        check();
        return trackManagement(mcp.health(id));
      },
      async listCheckpoints(id) {
        check();
        return checkpoints.list(id);
      },
      async getCheckpointDiff(id, checkpointId) {
        check();
        return checkpoints.diff(id, checkpointId);
      },
      async restoreCheckpoint(id, checkpointId) {
        return mutate(id, async (s) => {
          await checkpoints.restore(id, checkpointId, async (session) =>
            active.has(sessionIdSchema.parse(session)),
          );
          return s;
        });
      },
      async getSettings() {
        check();
        return settingsStore.getPublic();
      },
      async listPlugins() {
        check();
        return plugins.list();
      },
      async configurePlugin(input) {
        check();
        return plugins.configure(input);
      },
      async checkPlugin(id) {
        check();
        return plugins.health(id);
      },
      async browser(raw) {
        check();
        const input = browserRequestSchema.parse(raw);
        await store.get(input.sessionId); // Unknown sessions cannot probe another browser owner.
        return plugins.browser(input);
      },
      async getToolHooks() {
        check();
        return toolHooksStore.get();
      },
      async setToolHooks(config) {
        check();
        await toolHooksStore.set(config);
      },
      async updateSettings(input) {
        check();
        return settingsStore.update(configureInputSchema.parse(input));
      },
      async getModelContextWindow(model, signal, requestedSourceId) {
        check();
        const sourceId = await defaultSourceId(requestedSourceId);
        const requestSignal = AbortSignal.any(
          signal ? [signal, disposal.signal] : [disposal.signal],
        );
        const { provider } = await modelAccess.resolveProvider(
          sourceId,
          undefined,
          requestSignal,
          model,
        );
        check();
        return (
          (await provider.getModelContextWindow?.(model, requestSignal)) ?? null
        );
      },
      async listModels(signal, requestedSourceId, refresh) {
        const { provider, requestSignal } = await listingProvider(
          signal,
          requestedSourceId,
        );
        return provider.listModels(requestSignal, refresh);
      },
      async listModelCatalog(signal, requestedSourceId, refresh) {
        const { provider, requestSignal } = await listingProvider(
          signal,
          requestedSourceId,
        );
        if (!provider.listModelCatalog)
          throw new ForgeError(
            "provider",
            "This provider does not expose a model catalog.",
          );
        return provider.listModelCatalog(requestSignal, refresh);
      },
      async modelAccess(input, signal) {
        check();
        return modelAccess.request(input, signal);
      },
      async listSessions() {
        check();
        return store.list();
      },
      async listProjects() {
        check();
        return projectStore.list();
      },
      async getProject(id) {
        check();
        return projectStore.get(projectIdSchema.parse(id));
      },
      async saveProject(input) {
        check();
        return projectStore.save(saveProjectInputSchema.parse(input));
      },
      async removeProject(raw) {
        check();
        const input = removeProjectInputSchema.parse(raw);
        const removed = await projectStore.remove(input);
        if (input.deleteMemory)
          await projectMemories.deleteProjectMemory(removed.id);
        else await projectMemories.closeProject(removed.id);
        return removed;
      },
      async getUsageStats(filter) {
        check();
        return usageStatsService.getUsageStats(filter);
      },
      async getSession(id) {
        check();
        return store.get(sessionIdSchema.parse(id));
      },
      async listWorkspaceEntries(id, path) {
        check();
        const session = await store.get(sessionIdSchema.parse(id));
        const project = session.projectId
          ? await projectStore.find(session.projectId)
          : undefined;
        return listWorkspaceDirectory(session.workspace, path, {
          protectedRoots: [directory],
          ...(project?.additionalFolders.length
            ? { additionalRoots: project.additionalFolders }
            : {}),
          redactValues: [...taskSecrets.keys()],
        });
      },
      async readWorkspaceFile(id, path) {
        check();
        const session = await store.get(sessionIdSchema.parse(id));
        const project = session.projectId
          ? await projectStore.find(session.projectId)
          : undefined;
        return readWorkspaceFilePreview(session.workspace, path, {
          protectedRoots: [directory],
          ...(project?.additionalFolders.length
            ? { additionalRoots: project.additionalFolders }
            : {}),
          redactValues: [...taskSecrets.keys()],
        });
      },
      async getPublishedFile(rawSessionId, rawFileId) {
        check();
        return readSessionPublishedFile(
          store,
          publishedFiles,
          rawSessionId,
          rawFileId,
        );
      },
      async createSession(raw) {
        check();
        const input = createSessionInputSchema.parse(raw);
        const settings = await settingsStore.getPublic();
        const { workspace, projectId, model, providerSourceId, group } =
          await resolveNewSession(settings, input, (id) =>
            projectStore.get(id),
          );
        check();
        return store.create({
          workspace,
          ...(projectId ? { projectId } : {}),
          title: input.title ?? (input.dispatcher ? "Bot" : "New session"),
          titleSource:
            input.title === undefined && !input.dispatcher ? "default" : "user",
          ...(input.dispatcher
            ? { agentRole: { kind: "dispatcher" as const, ownerId: "local" } }
            : {}),
          ...(input.dispatchedBySessionId
            ? { dispatchedBySessionId: input.dispatchedBySessionId }
            : {}),
          model: settingsFields.model.parse(model),
          ...(providerSourceId ? { providerSourceId } : {}),
          ...(group ? { routeGroupId: group.id } : {}),
        });
      },
      async createSessionWithProfile(input) {
        check();
        const settings = await settingsStore.getPublic();
        check();
        return createSessionWithProfile(
          {
            store,
            settings,
            agentWorktrees,
            getProject: (id) => projectStore.get(id),
          },
          input,
          disposal.signal,
        );
      },
      run(raw, onEvent, approve, callerSignal, control) {
        check();
        const input = runInputSchema.parse(raw);
        if (controls.has(input.sessionId))
          return Promise.reject(
            control?.providerBinding
              ? new QueueAdmissionError()
              : new ForgeError(
                  "busy",
                  "This session already has an active run.",
                  true,
                ),
          );
        const controller = new AbortController();
        const signal = AbortSignal.any([
          callerSignal,
          disposal.signal,
          controller.signal,
        ]);
        // Defer work so the reservation exists before the first asynchronous boundary.
        const operation = Promise.resolve().then(() =>
          runSession(input, onEvent, approve, signal, control),
        );
        active.set(input.sessionId, operation);
        track(input.sessionId, controller, operation);
        return operation;
      },
      dispose() {
        if (closing) return closing;
        disposed = true;
        inputQueue.stop();
        disposal.abort();
        const mcpDisposal = mcp.dispose();
        closing = Promise.allSettled([
          ...[...controls.values()].map((c) => c.work),
          ...management,
          mcpDisposal,
          pricing.dispose(),
        ]).then(async () => {
          try {
            try {
              if (asyncTasks) await (await asyncTasks).dispose();
            } finally {
              await modelAccess.dispose();
            }
          } finally {
            await Promise.allSettled(pendingTitles());
            try {
              await inputQueue.dispose();
            } finally {
              try {
                try {
                  await projectMemories.closeProjectStores();
                } finally {
                  await memories.close();
                }
              } finally {
                try {
                  await mcpDisposal;
                } finally {
                  try {
                    await plugins.dispose();
                  } finally {
                    await lspPool.dispose();
                  }
                }
              }
            }
          }
        });
        return closing;
      },
    };
  } catch (error) {
    await startup.unwind();
    throw error;
  }
};
