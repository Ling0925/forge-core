import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostRuntime } from "../../src/host/superagent";
import type {
  DispatcherEvent,
  HostEvent,
  Message,
  ModelProvider,
  ProviderResponse,
  ToolCall,
} from "../../src/shared";

let tempRoot = "";
let stateDir = "";
let mainWorkspace = "";
let projectWorkspace = "";
let activeHosts: Array<{ dispose(): Promise<void> }> = [];

beforeEach(async () => {
  activeHosts = [];
  tempRoot = await mkdtemp(join(tmpdir(), "forge-dispatcher-"));
  stateDir = join(tempRoot, "state");
  mainWorkspace = join(tempRoot, "main");
  projectWorkspace = join(tempRoot, "proj-alpha");
  await mkdir(mainWorkspace, { recursive: true });
  await mkdir(projectWorkspace, { recursive: true });
});

afterEach(async () => {
  for (const host of activeHosts) {
    await host.dispose();
  }
  activeHosts = [];
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function toolCall(name: string, args: unknown): ToolCall {
  return {
    id: `call_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function parseToolPayload(raw: string | undefined): Record<string, unknown> {
  const envelope = JSON.parse(raw ?? "{}") as { content?: string };
  return JSON.parse(envelope.content ?? "{}") as Record<string, unknown>;
}

function scriptedProvider(
  handler: (
    messages: readonly Message[],
    isDispatcher: boolean,
  ) => ProviderResponse | Promise<ProviderResponse>,
): ModelProvider {
  return {
    listModels: async () => ["test-model"],
    complete: async (messages) => {
      const system = messages[0]?.content ?? "";
      if (system.includes("Generate only a concise single-line task title")) {
        return { message: { role: "assistant", content: "Auto Title" } };
      }
      const isDispatcher = system.includes("central Bot / Dispatcher");
      return handler(messages, isDispatcher);
    },
  };
}

async function waitFor<T>(
  predicate: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5000,
  describeState?: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  const extra = describeState ? `: ${describeState()}` : "";
  throw new Error(`Timed out waiting for condition${extra}`);
}

describe("Bot / Dispatcher engine", () => {
  it("returns a singleton local dispatcher session via getDispatcherSession RPC", async () => {
    const hosted = await createHostRuntime({
      stateDir,
      providerFactory: () =>
        scriptedProvider(() => ({
          message: { role: "assistant", content: "ok" },
        })),
    });
    activeHosts.push(hosted);
    await hosted.harness.updateSettings({
      settings: {
        baseUrl: "http://127.0.0.1:1/v1",
        model: "test-model",
        apiMode: "chat-completions",
      },
      apiKey: "test-key",
    });

    const first = await hosted.runtime.request({
      id: randomUUID(),
      method: "getDispatcherSession",
      workspace: mainWorkspace,
    });
    expect(first.ok).toBe(true);
    if (!first.ok || first.method !== "getDispatcherSession")
      throw new Error("unexpected");
    expect(first.result.agentRole).toEqual({
      kind: "dispatcher",
      ownerId: "local",
    });
    expect(first.result.title).toBe("Bot");

    const second = await hosted.runtime.request({
      id: randomUUID(),
      method: "getDispatcherSession",
      workspace: mainWorkspace,
    });
    expect(second.ok).toBe(true);
    if (!second.ok || second.method !== "getDispatcherSession")
      throw new Error("unexpected");
    expect(second.result.id).toBe(first.result.id);
  });

  it("dispatches async project sessions, continues existing sessions, and pushes live + durable completion notices", async () => {
    const events: HostEvent[] = [];
    let dispatchedSessionId = "";

    const hosted = await createHostRuntime({
      stateDir,
      providerFactory: () =>
        scriptedProvider((messages, isDispatcher) => {
          if (!isDispatcher) {
            const lastUser = [...messages]
              .reverse()
              .find((m) => m.role === "user");
            return {
              message: {
                role: "assistant",
                content: `Worker finished: ${lastUser?.content ?? ""}`,
              },
            };
          }
          const last = messages[messages.length - 1];
          if (last?.role === "user" && last.content.includes("Dispatch task")) {
            return {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [toolCall("bot_list_projects", {})],
              },
            };
          }
          if (last?.role === "tool") {
            const payload = parseToolPayload(last.content);
            if (Array.isArray(payload.projects)) {
              return {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    toolCall("bot_dispatch", {
                      projectId: "alpha",
                      title: "Alpha Feature",
                      prompt: "Implement feature X",
                    }),
                  ],
                },
              };
            }
            if (
              typeof payload.sessionId === "string" &&
              payload.action === "created"
            ) {
              dispatchedSessionId = payload.sessionId;
              return {
                message: {
                  role: "assistant",
                  content: `Dispatched Alpha Feature (${payload.sessionId}).`,
                },
              };
            }
            if (payload.action === "continued") {
              return {
                message: {
                  role: "assistant",
                  content: `Continued session ${payload.sessionId}.`,
                },
              };
            }
            if (Array.isArray(payload.recentMessages)) {
              return {
                message: {
                  role: "assistant",
                  content: `Read session ${payload.id} (${payload.status}).`,
                },
              };
            }
          }
          if (last?.role === "user" && last.content.includes("Follow up")) {
            return {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  toolCall("bot_dispatch", {
                    sessionId: dispatchedSessionId,
                    prompt: "Add unit tests too",
                  }),
                ],
              },
            };
          }
          if (last?.role === "user" && last.content.includes("Check status")) {
            return {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  toolCall("bot_read_session", {
                    sessionId: dispatchedSessionId,
                  }),
                ],
              },
            };
          }
          return {
            message: { role: "assistant", content: "Ready." },
          };
        }),
    });
    activeHosts.push(hosted);

    await hosted.harness.updateSettings({
      settings: {
        baseUrl: "http://127.0.0.1:1/v1",
        model: "test-model",
        apiMode: "chat-completions",
        defaultPermission: "unrestricted",
      },
      apiKey: "test-key",
    });
    await hosted.harness.saveProject?.({
      project: {
        id: "alpha",
        name: "Alpha Project",
        primaryWorkspace: projectWorkspace,
        additionalFolders: [],
      },
      expectedRevision: 0,
    });

    hosted.runtime.subscribe((msg) => {
      if (msg.kind === "event") events.push(msg.data);
    });

    const botRes = await hosted.runtime.request({
      id: randomUUID(),
      method: "getDispatcherSession",
      workspace: mainWorkspace,
    });
    if (!botRes.ok || botRes.method !== "getDispatcherSession")
      throw new Error("failed to get dispatcher session");
    const bot = botRes.result;

    // 1. Ask Bot to dispatch a task to Alpha Project
    const run1 = await hosted.runtime.request({
      id: randomUUID(),
      method: "startRun",
      input: { sessionId: bot.id, prompt: "Dispatch task to alpha" },
    });
    expect(run1.ok).toBe(true);

    // Wait for both dispatched + completed live DispatcherEvents
    const dispatcherEvents = () =>
      events.filter(
        (e): e is DispatcherEvent =>
          "type" in e && e.type === "dispatcher_update",
      );

    const dispatchedEv = await waitFor(
      () => dispatcherEvents().find((e) => e.notice.kind === "dispatched"),
      5000,
      () =>
        JSON.stringify(
          events.map((e) => ("event" in e ? e.event.type : e.type)),
        ),
    );
    expect(dispatchedEv.dispatcherSessionId).toBe(bot.id);
    expect(dispatchedEv.notice.projectId).toBe("alpha");
    expect(dispatchedEv.notice.action).toBe("created");

    const completedEv = await waitFor(() =>
      dispatcherEvents().find(
        (e) =>
          e.notice.kind === "completed" &&
          e.notice.childSessionId === dispatchedEv.notice.childSessionId,
      ),
    );
    expect(completedEv.notice.summary).toContain("Implement feature X");

    // Verify child session has dispatchedBySessionId & projectId
    const child = await hosted.harness.getSession(
      dispatchedEv.notice.childSessionId,
    );
    expect(child.dispatchedBySessionId).toBe(bot.id);
    expect(child.projectId).toBe("alpha");

    // Wait for durable persistence on Bot session
    const botAfter1 = await waitFor(async () => {
      const snap = await hosted.harness.getSession(bot.id);
      return snap.events.some(
        (e) =>
          e.type === "dispatcher_notice" &&
          e.notice.kind === "completed" &&
          e.notice.childSessionId === child.id,
      )
        ? snap
        : undefined;
    });
    expect(botAfter1.events.some((e) => e.type === "dispatcher_notice")).toBe(
      true,
    );

    // 2. Ask Bot to continue the existing dispatched session
    await waitFor(
      () =>
        !hosted.runtime
          .hostState()
          .runs.some((r) => r.sessionId === bot.id || r.sessionId === child.id),
    );
    const run2 = await hosted.runtime.request({
      id: randomUUID(),
      method: "startRun",
      input: { sessionId: bot.id, prompt: "Follow up on alpha" },
    });
    expect(run2.ok).toBe(true);

    const continuedEv = await waitFor(() =>
      dispatcherEvents().find(
        (e) =>
          e.notice.kind === "dispatched" && e.notice.action === "continued",
      ),
    );
    expect(continuedEv.notice.childSessionId).toBe(child.id);

    const completedEv2 = await waitFor(() =>
      dispatcherEvents().find(
        (e) =>
          e.notice.kind === "completed" &&
          e.notice.summary?.includes("Add unit tests too"),
      ),
    );
    expect(completedEv2.notice.childSessionId).toBe(child.id);
  });

  it("emits approval_requested and approval_resolved notices for dispatched child sessions", async () => {
    const events: HostEvent[] = [];

    const hosted = await createHostRuntime({
      stateDir,
      providerFactory: () =>
        scriptedProvider((messages, isDispatcher) => {
          if (isDispatcher) {
            const last = messages[messages.length - 1];
            if (last?.role === "user") {
              return {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    toolCall("bot_dispatch", {
                      title: "Run Echo",
                      prompt: "Run echo hello",
                      permission: "workspace",
                    }),
                  ],
                },
              };
            }
            return {
              message: { role: "assistant", content: "Dispatched Run Echo." },
            };
          }
          const last = messages[messages.length - 1];
          if (last?.role === "user") {
            return {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  toolCall("run_command", {
                    argv: ["sh", "-c", "echo hello"],
                    timeout_ms: 5000,
                  }),
                ],
              },
            };
          }
          return {
            message: { role: "assistant", content: "Echo command done." },
          };
        }),
    });
    activeHosts.push(hosted);

    await hosted.harness.updateSettings({
      settings: {
        baseUrl: "http://127.0.0.1:1/v1",
        model: "test-model",
        apiMode: "chat-completions",
        defaultPermission: "workspace",
      },
      apiKey: "test-key",
    });

    hosted.runtime.subscribe((msg) => {
      if (msg.kind === "event") events.push(msg.data);
    });

    const botRes = await hosted.runtime.request({
      id: randomUUID(),
      method: "getDispatcherSession",
      workspace: mainWorkspace,
    });
    if (!botRes.ok || botRes.method !== "getDispatcherSession")
      throw new Error("failed");
    const bot = botRes.result;

    await hosted.runtime.request({
      id: randomUUID(),
      method: "startRun",
      input: { sessionId: bot.id, prompt: "Run a shell echo" },
    });

    const dispatcherEvents = () =>
      events.filter(
        (e): e is DispatcherEvent =>
          "type" in e && e.type === "dispatcher_update",
      );

    const approvalEv = await waitFor(
      () =>
        dispatcherEvents().find((e) => e.notice.kind === "approval_requested"),
      5000,
      () =>
        JSON.stringify(
          events.map((e) => ("event" in e ? e.event.type : e.type)),
        ),
    );
    expect(approvalEv.notice.approval?.toolName).toBe("run_command");
    expect(approvalEv.notice.runId).toBeTruthy();

    // Approve directly from host RPC using runId + approval.id from the notice card
    const answerRes = await hosted.runtime.request({
      id: randomUUID(),
      method: "answerApproval",
      runId: approvalEv.notice.runId as never,
      approvalId: approvalEv.notice.approval!.id,
      approved: true,
    });
    expect(answerRes.ok).toBe(true);

    const resolvedEv = await waitFor(() =>
      dispatcherEvents().find((e) => e.notice.kind === "approval_resolved"),
    );
    expect(resolvedEv.notice.approved).toBe(true);
    expect(resolvedEv.notice.approvalId).toBe(approvalEv.notice.approval!.id);

    const doneEv = await waitFor(() =>
      dispatcherEvents().find((e) => e.notice.kind === "completed"),
    );
    expect(doneEv.notice.summary).toContain("Echo command done.");
  });
});
