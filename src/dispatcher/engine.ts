import { randomUUID } from "node:crypto";
import {
  type DispatcherEvent,
  type DispatcherNoticePayload,
  ForgeError,
  type HarnessService,
  type Message,
  type RuntimeHost,
  type SessionId,
  type SessionSnapshot,
  type WorkerMessage,
} from "../shared";
import { dispatcherInstructions } from "./prompts";
import { createDispatcherTools } from "./tools";

export interface DispatcherDeps {
  harness: HarnessService;
  runtime: () => RuntimeHost | undefined;
  emit: (event: DispatcherEvent) => void;
}

function summarizeAssistantText(
  messages: readonly Message[],
  maxChars = 600,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const text = (message.content ?? "").trim();
    if (!text) continue;
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars - 1)}…`;
  }
  return undefined;
}

function summarizeRecentMessages(
  messages: readonly Message[],
  limit: number,
): readonly { role: string; text: string }[] {
  const out: { role: string; text: string }[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const message = messages[i];
    if (!message || message.role === "system") continue;
    let text = "";
    if (message.role === "user") text = message.content;
    else if (message.role === "assistant") {
      text =
        message.content?.trim() ||
        (message.tool_calls?.length
          ? `[called tools: ${message.tool_calls.map((c) => c.function.name).join(", ")}]`
          : "");
    } else if (message.role === "tool") {
      text = message.content;
    }
    const clean = text.trim();
    if (!clean) continue;
    out.push({
      role: message.role,
      text: clean.length > 500 ? `${clean.slice(0, 499)}…` : clean,
    });
  }
  return out.reverse();
}

export function createDispatcher(deps: DispatcherDeps) {
  const { harness, runtime: getRuntime, emit } = deps;
  const pendingNotices = new Map<
    SessionId,
    Array<{ timestamp: string; notice: DispatcherNoticePayload }>
  >();
  const draining = new Map<SessionId, Promise<void>>();
  const retryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>();
  let creatingSession: Promise<SessionSnapshot> | undefined;
  let disposed = false;

  const requireRuntime = (): RuntimeHost => {
    const host = getRuntime();
    if (!host)
      throw new ForgeError("internal", "Host runtime is not initialized.");
    return host;
  };

  const scheduleDrain = (
    dispatcherSessionId: SessionId,
    delayMs = 30,
  ): void => {
    if (disposed || retryTimers.has(dispatcherSessionId)) return;
    const timer = setTimeout(() => {
      retryTimers.delete(dispatcherSessionId);
      void drainNotices(dispatcherSessionId);
    }, delayMs);
    timer.unref?.();
    retryTimers.set(dispatcherSessionId, timer);
  };

  const drainNotices = (dispatcherSessionId: SessionId): Promise<void> => {
    const existing = draining.get(dispatcherSessionId);
    if (existing) return existing;
    const append = harness.appendSessionEvent;
    if (!append) return Promise.resolve();
    const run = (async () => {
      while (!disposed) {
        const queue = pendingNotices.get(dispatcherSessionId);
        if (!queue?.length) {
          pendingNotices.delete(dispatcherSessionId);
          return;
        }
        const host = getRuntime();
        if (
          host
            ?.hostState()
            .runs.some((r) => r.sessionId === dispatcherSessionId)
        ) {
          scheduleDrain(dispatcherSessionId, 60);
          return;
        }
        const next = queue[0];
        if (!next) return;
        try {
          await append(dispatcherSessionId, {
            type: "dispatcher_notice",
            sessionId: dispatcherSessionId,
            timestamp: next.timestamp,
            notice: next.notice,
          });
          queue.shift();
        } catch (error) {
          if (error instanceof ForgeError && error.code === "busy") {
            scheduleDrain(dispatcherSessionId, 40);
            return;
          }
          // Drop malformed/deleted target notice to avoid infinite loop.
          queue.shift();
        }
      }
    })().finally(() => {
      draining.delete(dispatcherSessionId);
    });
    draining.set(dispatcherSessionId, run);
    return run;
  };

  const persistNotice = (
    dispatcherSessionId: SessionId,
    timestamp: string,
    notice: DispatcherNoticePayload,
  ): void => {
    if (!harness.appendSessionEvent) return;
    const queue = pendingNotices.get(dispatcherSessionId) ?? [];
    queue.push({ timestamp, notice });
    pendingNotices.set(dispatcherSessionId, queue);
    void drainNotices(dispatcherSessionId);
  };

  const publishNotice = (
    dispatcherSessionId: SessionId,
    timestamp: string,
    notice: DispatcherNoticePayload,
    persist: boolean,
  ): void => {
    emit({
      type: "dispatcher_update",
      dispatcherSessionId,
      timestamp,
      notice,
    });
    if (persist) persistNotice(dispatcherSessionId, timestamp, notice);
  };

  const getOrCreateSession = async (
    requestedWorkspace?: string,
  ): Promise<SessionSnapshot> => {
    const findExisting = async () => {
      const sessions = await harness.listSessions();
      const existing = sessions.find(
        (summary) =>
          summary.agentRole?.kind === "dispatcher" && !summary.archived,
      );
      if (existing) return harness.getSession(existing.id);
      return undefined;
    };
    const found = await findExisting();
    if (found) return found;
    if (creatingSession) return creatingSession;
    creatingSession = (async () => {
      const again = await findExisting();
      if (again) return again;
      let targetWorkspace = requestedWorkspace;
      if (!targetWorkspace && harness.listProjects) {
        const projects = await harness.listProjects();
        targetWorkspace = projects[0]?.primaryWorkspace;
      }
      if (!targetWorkspace) {
        const sessions = await harness.listSessions();
        targetWorkspace = sessions[0]?.workspace;
      }
      if (!targetWorkspace) {
        targetWorkspace = process.cwd();
      }
      return harness.createSession({
        workspace: targetWorkspace,
        title: "Bot",
        dispatcher: true,
      });
    })().finally(() => {
      creatingSession = undefined;
    });
    return creatingSession;
  };

  const sessionTools = (session: SessionSnapshot) => {
    if (session.agentRole?.kind !== "dispatcher") return undefined;
    const dispatcherId = session.id;
    const registry = createDispatcherTools({
      async listProjects() {
        const projects = harness.listProjects
          ? await harness.listProjects()
          : [];
        return {
          projects: projects.map((project) => ({
            id: project.id,
            name: project.name,
            ...(project.description
              ? { description: project.description }
              : {}),
            primaryWorkspace: project.primaryWorkspace,
            additionalFolders: project.additionalFolders,
          })),
        };
      },
      async listSessions(input) {
        const host = requireRuntime();
        const runs = host.hostState().runs;
        const runBySession = new Map(runs.map((run) => [run.sessionId, run]));
        const all = await harness.listSessions();
        const filtered = all.filter((item) => {
          if (item.id === dispatcherId) return false;
          if (!input.includeArchived && item.archived) return false;
          if (input.projectId && item.projectId !== input.projectId)
            return false;
          if (
            input.dispatchedOnly &&
            item.dispatchedBySessionId !== dispatcherId
          )
            return false;
          const live = runBySession.get(item.id);
          const effectiveStatus = live?.status ?? item.status;
          if (input.status && effectiveStatus !== input.status) return false;
          return true;
        });
        const limit = input.limit ?? 30;
        return {
          total: filtered.length,
          sessions: filtered.slice(0, limit).map((item) => {
            const live = runBySession.get(item.id);
            return {
              id: item.id,
              title: item.title,
              status: live?.status ?? item.status,
              isRunning: live !== undefined,
              ...(live ? { runId: live.runId } : {}),
              pendingApprovals: live?.pendingApprovals.length ?? 0,
              ...(item.projectId ? { projectId: item.projectId } : {}),
              workspace: item.workspace,
              model: item.model,
              updatedAt: item.updatedAt,
              ...(item.archived ? { archived: true } : {}),
              ...(item.dispatchedBySessionId
                ? { dispatchedBySessionId: item.dispatchedBySessionId }
                : {}),
              ...(item.agentProfileId
                ? { agentProfileId: item.agentProfileId }
                : {}),
            };
          }),
        };
      },
      async readSession(input) {
        const host = requireRuntime();
        const target = await harness.getSession(input.sessionId);
        const live = host
          .hostState()
          .runs.find((run) => run.sessionId === target.id);
        return {
          id: target.id,
          title: target.title,
          status: live?.status ?? target.status,
          isRunning: live !== undefined,
          ...(live ? { runId: live.runId } : {}),
          ...(target.projectId ? { projectId: target.projectId } : {}),
          workspace: target.workspace,
          model: target.model,
          updatedAt: target.updatedAt,
          ...(target.archived ? { archived: true } : {}),
          ...(target.plan ? { plan: target.plan } : {}),
          changesCount: target.changes.length,
          changedFiles: target.changes
            .slice(-20)
            .map((change) => ({ path: change.path, kind: change.kind })),
          pendingApprovals: (live?.pendingApprovals ?? []).map((approval) => ({
            id: approval.id,
            toolName: approval.toolName,
            summary: approval.description,
            ...(approval.command?.length
              ? { command: approval.command.join(" ") }
              : {}),
          })),
          recentMessages: summarizeRecentMessages(
            target.messages,
            input.recentMessages ?? 8,
          ),
        };
      },
      async dispatch(input) {
        const host = requireRuntime();
        if (input.sessionId === dispatcherId) {
          throw new ForgeError(
            "invalid_input",
            "Cannot dispatch a task to the dispatcher session itself.",
          );
        }
        let target: SessionSnapshot;
        let action: "created" | "continued" | "steered" | "queued";
        let runId: string | undefined;

        if (input.sessionId) {
          target = await harness.getSession(input.sessionId);
          const live = host
            .hostState()
            .runs.find((run) => run.sessionId === target.id);
          if (live) {
            const steer = await host.request({
              id: randomUUID(),
              method: "steerRun",
              runId: live.runId,
              prompt: input.prompt,
            });
            if (steer.ok) {
              action = "steered";
              runId = live.runId;
            } else if (harness.inputQueue) {
              const queued = await host.request({
                id: randomUUID(),
                method: "enqueueInput",
                input: {
                  inputId: randomUUID(),
                  input: {
                    sessionId: target.id,
                    prompt: input.prompt,
                    ...(input.mode ? { mode: input.mode } : {}),
                    ...(input.permission
                      ? { permission: input.permission }
                      : {}),
                    ...(input.model ? { model: input.model } : {}),
                  },
                },
              });
              if (!queued.ok)
                throw new ForgeError(
                  queued.error.code,
                  queued.error.message,
                  queued.error.retryable,
                );
              action = "queued";
              runId = live.runId;
            } else {
              throw new ForgeError(
                steer.error.code,
                steer.error.message,
                steer.error.retryable,
              );
            }
          } else {
            const started = await host.request({
              id: randomUUID(),
              method: "startRun",
              input: {
                sessionId: target.id,
                prompt: input.prompt,
                ...(input.mode ? { mode: input.mode } : {}),
                ...(input.permission ? { permission: input.permission } : {}),
                ...(input.model ? { model: input.model } : {}),
              },
            });
            if (!started.ok)
              throw new ForgeError(
                started.error.code,
                started.error.message,
                started.error.retryable,
              );
            action = "continued";
            runId =
              started.method === "startRun" ? started.result.runId : undefined;
          }
        } else {
          const targetProjectId = input.projectId;
          const targetWorkspace = targetProjectId
            ? undefined
            : (input.workspace ?? session.workspace);
          if (input.profileId && harness.createSessionWithProfile) {
            target = await harness.createSessionWithProfile({
              profileId: input.profileId,
              ...(targetProjectId
                ? { projectId: targetProjectId }
                : { workspace: targetWorkspace }),
              ...(input.title ? { title: input.title } : {}),
              dispatchedBySessionId: dispatcherId,
              isolation: targetProjectId ? "shared" : input.isolation,
            });
          } else {
            target = await harness.createSession({
              ...(targetProjectId
                ? { projectId: targetProjectId }
                : { workspace: targetWorkspace }),
              ...(input.title ? { title: input.title } : {}),
              ...(input.model ? { model: input.model } : {}),
              dispatchedBySessionId: dispatcherId,
            });
          }
          const started = await host.request({
            id: randomUUID(),
            method: "startRun",
            input: {
              sessionId: target.id,
              prompt: input.prompt,
              ...(input.mode ? { mode: input.mode } : {}),
              ...(input.permission ? { permission: input.permission } : {}),
              ...(input.model ? { model: input.model } : {}),
            },
          });
          if (!started.ok)
            throw new ForgeError(
              started.error.code,
              started.error.message,
              started.error.retryable,
            );
          action = "created";
          runId =
            started.method === "startRun" ? started.result.runId : undefined;
        }

        const now = new Date().toISOString();
        publishNotice(
          dispatcherId,
          now,
          {
            noticeId: randomUUID(),
            childSessionId: target.id,
            ...(runId ? { runId } : {}),
            kind: "dispatched",
            title: target.title,
            ...(target.projectId ? { projectId: target.projectId } : {}),
            workspace: target.workspace,
            status: "running",
            action,
            summary:
              input.prompt.length > 240
                ? `${input.prompt.slice(0, 239)}…`
                : input.prompt,
          },
          false,
        );

        return {
          sessionId: target.id,
          ...(runId ? { runId } : {}),
          title: target.title,
          ...(target.projectId ? { projectId: target.projectId } : {}),
          workspace: target.workspace,
          status: "running",
          action,
        };
      },
      async cancelSession(input) {
        const host = requireRuntime();
        const live = host
          .hostState()
          .runs.find((run) => run.sessionId === input.sessionId);
        if (live) {
          const response = await host.request({
            id: randomUUID(),
            method: "cancelRun",
            runId: live.runId,
          });
          if (!response.ok)
            throw new ForgeError(
              response.error.code,
              response.error.message,
              response.error.retryable,
            );
          return { sessionId: input.sessionId, cancelled: true };
        }
        const cancelled = await harness.cancelSession(input.sessionId);
        return { sessionId: input.sessionId, cancelled };
      },
      async answerApproval(input) {
        const host = requireRuntime();
        const live = host
          .hostState()
          .runs.find((run) => run.sessionId === input.sessionId);
        if (!live)
          throw new ForgeError(
            "not_found",
            "Target session has no active run.",
          );
        const approval = input.approvalId
          ? live.pendingApprovals.find((item) => item.id === input.approvalId)
          : live.pendingApprovals[0];
        if (!approval)
          throw new ForgeError(
            "not_found",
            "No matching pending approval on target session.",
          );
        const response = await host.request({
          id: randomUUID(),
          method: "answerApproval",
          runId: live.runId,
          approvalId: approval.id,
          approved: input.approved,
        });
        if (!response.ok)
          throw new ForgeError(
            response.error.code,
            response.error.message,
            response.error.retryable,
          );
        return {
          sessionId: input.sessionId,
          runId: live.runId,
          approvalId: approval.id,
          approved: input.approved,
        };
      },
      async archiveSession(input) {
        if (input.sessionId === dispatcherId) {
          throw new ForgeError(
            "invalid_input",
            "Cannot archive the dispatcher session.",
          );
        }
        const updated = await harness.archiveSession(
          input.sessionId,
          input.archived,
        );
        return {
          sessionId: updated.id,
          title: updated.title,
          archived: updated.archived === true,
        };
      },
    });
    return {
      registry,
      instructions: dispatcherInstructions,
    };
  };

  const canReadSession = (reader: SessionSnapshot): boolean =>
    reader.agentRole?.kind === "dispatcher";

  const onRuntimeMessage = (message: WorkerMessage): void => {
    if (message.kind !== "event") return;
    if (!("runId" in message.data)) return;
    const { runId, event } = message.data;
    if (
      event.type !== "approval_requested" &&
      event.type !== "approval_resolved" &&
      event.type !== "run_finished"
    )
      return;

    void (async () => {
      let child: SessionSnapshot;
      try {
        child = await harness.getSession(event.sessionId);
      } catch {
        return;
      }
      const botId = child.dispatchedBySessionId;
      if (!botId) return;

      if (event.type === "approval_requested") {
        publishNotice(
          botId,
          event.timestamp,
          {
            noticeId: randomUUID(),
            childSessionId: child.id,
            runId,
            kind: "approval_requested",
            title: child.title,
            ...(child.projectId ? { projectId: child.projectId } : {}),
            workspace: child.workspace,
            status: "awaiting_approval",
            approval: {
              id: event.request.id,
              toolName: event.request.toolName,
              summary: event.request.description,
              ...(event.request.command?.length
                ? { command: event.request.command.join(" ") }
                : {}),
            },
          },
          true,
        );
        return;
      }

      if (event.type === "approval_resolved") {
        publishNotice(
          botId,
          event.timestamp,
          {
            noticeId: randomUUID(),
            childSessionId: child.id,
            runId,
            kind: "approval_resolved",
            title: child.title,
            ...(child.projectId ? { projectId: child.projectId } : {}),
            workspace: child.workspace,
            status: child.status,
            approvalId: event.approvalId,
            approved: event.approved,
          },
          true,
        );
        return;
      }

      const summary = summarizeAssistantText(child.messages);
      publishNotice(
        botId,
        event.timestamp,
        {
          noticeId: randomUUID(),
          childSessionId: child.id,
          runId,
          kind: event.status,
          title: child.title,
          ...(child.projectId ? { projectId: child.projectId } : {}),
          workspace: child.workspace,
          status: event.status,
          ...(summary ? { summary } : {}),
          changesCount: child.changes.length,
        },
        true,
      );
    })();
  };

  const sessionSettled = (sessionId: SessionId): void => {
    if (pendingNotices.get(sessionId)?.length) {
      void drainNotices(sessionId);
    }
  };

  const flush = async (): Promise<void> => {
    disposed = true;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    await Promise.allSettled([...draining.values()]);
  };

  return {
    getOrCreateSession,
    sessionTools,
    canReadSession,
    onRuntimeMessage,
    sessionSettled,
    flush,
  };
}
