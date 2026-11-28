import { ForgeError } from "./errors";
import {
  type ForgeBridge,
  type HostEvent,
  type RpcRequest,
  type RpcResponse,
  hostEventSchema,
  rpcRequestSchema,
  rpcResponseSchema,
} from "./ipc";

export interface BridgeTransport {
  request(input: RpcRequest): Promise<unknown>;
  onEvent(listener: (raw: unknown) => void): void;
}
type Results = {
  [M in RpcRequest["method"]]: Extract<
    RpcResponse,
    { ok: true; method: M }
  >["result"];
};

export class HostResponseError extends Error {
  constructor(
    readonly method: RpcRequest["method"],
    readonly reason: "schema_mismatch" | "id_mismatch" | "method_mismatch",
  ) {
    // Only local method names and fixed labels, never payloads, Zod issues or received IDs.
    super(
      `Invalid host response for ${method}: ${reason}. The Core/client contract or cached build may differ. Refresh the client; after a Core update, wait for active tasks to finish before restarting Core. No request was automatically replayed.`,
    );
    this.name = "HostResponseError";
  }
}

// LAN HTTP is not a secure context: randomUUID may be absent, getRandomValues is available.
export function requestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function createTransportBridge(transport: BridgeTransport): ForgeBridge {
  const listeners = new Set<(event: HostEvent) => void>();
  const events: HostEvent[] = [];
  let starting = 0;
  const deliver = (): void => {
    if (starting || !listeners.size) return;
    for (const event of events.splice(0))
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          /* Consumer isolation. */
        }
      }
  };
  transport.onEvent((raw) => {
    const parsed = hostEventSchema.safeParse(raw);
    if (parsed.success) {
      events.push(parsed.data);
      setTimeout(deliver, 0);
    }
  });
  async function request<M extends RpcRequest["method"]>(
    method: M,
    fields: object = {},
  ): Promise<Results[M]> {
    const input = rpcRequestSchema.parse({
      id: requestId(),
      method,
      ...fields,
    });
    // Never replay uncertain effects when the transport fails.
    const raw = await transport.request(input);
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      if ("id" in raw && typeof raw.id === "string" && raw.id !== input.id)
        throw new HostResponseError(method, "id_mismatch");
      if (
        "method" in raw &&
        typeof raw.method === "string" &&
        raw.method !== method
      )
        throw new HostResponseError(method, "method_mismatch");
    }
    const response = rpcResponseSchema.safeParse(raw);
    if (!response.success)
      throw new HostResponseError(method, "schema_mismatch");
    if (!response.data.ok) {
      const { code, message, retryable } = response.data.error;
      throw new ForgeError(code, message, retryable);
    }
    return response.data.result as Results[M];
  }
  return Object.freeze({
    getHostState: () => request("getHostState"),
    getSuperAgentState: () => request("getSuperAgentState"),
    listSuperAgentTriggers: (query) =>
      request("listSuperAgentTriggers", { query }),
    listWorkItems: (query) => request("listWorkItems", { query }),
    getWorkItem: (workId) => request("getWorkItem", { workId }),
    stopWorkItem: (workId, reason) =>
      request("stopWorkItem", { workId, reason }),
    resumeWorkItem: (workId) => request("resumeWorkItem", { workId }),
    listSuggestions: (state) => request("listSuggestions", { state }),
    decideSuggestion: (suggestionId, accept) =>
      request("decideSuggestion", { suggestionId, accept }),
    listOutbox: (state) => request("listOutbox", { state }),
    decideOutbox: (outboxId, approve) =>
      request("decideOutbox", { outboxId, approve }),
    inputQueue: {
      enqueue: (input) => request("enqueueInput", { input }),
      list: (sessionId) => request("listInputs", { sessionId }),
      cancel: (sessionId, inputId) =>
        request("cancelInput", { sessionId, inputId }),
      pause: (sessionId) => request("pauseInputs", { sessionId }),
      resume: (sessionId) => request("resumeInputs", { sessionId }),
    },
    getSettings: () => request("getSettings"),
    modelAccess: (input) => request("modelAccess", { input }),
    updateSettings: (input) => request("updateSettings", { input }),
    listModels: (sourceId, refresh) =>
      request("listModels", {
        ...(sourceId === undefined ? {} : { sourceId }),
        ...(refresh === undefined ? {} : { refresh }),
      }),
    listSessions: () => request("listSessions"),
    listProjects: () => request("listProjects"),
    getProject: (projectId) => request("getProject", { projectId }),
    saveProject: (input) => request("saveProject", { input }),
    removeProject: (input) => request("removeProject", { input }),
    getDispatcherSession: (workspace) =>
      request(
        "getDispatcherSession",
        workspace === undefined ? {} : { workspace },
      ),
    createSession: (input) => request("createSession", { input }),
    getSession: (sessionId) => request("getSession", { sessionId }),
    getSessionPage: (sessionId, page) =>
      request("getSessionPage", {
        sessionId,
        ...(page === undefined ? {} : { page }),
      }),
    getPublishedFile: (sessionId, fileId) =>
      request("getPublishedFile", { sessionId, fileId }),
    compactSession: (sessionId) => request("compactSession", { sessionId }),
    forkSession: (sessionId, boundary) =>
      request("forkSession", { sessionId, boundary }),
    renameSession: (sessionId, title) =>
      request("renameSession", { sessionId, title }),
    archiveSession: (sessionId, archived) =>
      request("archiveSession", { sessionId, archived }),
    getUsageStats: (filter) =>
      request("getUsageStats", filter ? { filter } : {}),
    getDiagnostics: (sessionId) => request("getDiagnostics", { sessionId }),
    getProjectContext: (sessionId) =>
      request("getProjectContext", { sessionId }),
    listMcpServers: () => request("listMcpServers"),
    registerMcpServer: (input) => request("registerMcpServer", { input }),
    setMcpEnabled: async (serverId, enabled) => {
      await request("setMcpEnabled", { serverId, enabled });
    },
    removeMcpServer: async (serverId) => {
      await request("removeMcpServer", { serverId });
    },
    getMcpHealth: (serverId) => request("getMcpHealth", { serverId }),
    listPlugins: () => request("listPlugins"),
    configurePlugin: (input) => request("configurePlugin", { input }),
    checkPlugin: (pluginId) => request("checkPlugin", { pluginId }),
    browser: (input) => request("browser", { input }),
    listCheckpoints: (sessionId) => request("listCheckpoints", { sessionId }),
    getCheckpointDiff: (sessionId, checkpointId) =>
      request("getCheckpointDiff", { sessionId, checkpointId }),
    restoreCheckpoint: (sessionId, checkpointId) =>
      request("restoreCheckpoint", { sessionId, checkpointId }),
    listWorkspaceEntries: (sessionId, path) =>
      request(
        "listWorkspaceEntries",
        path === undefined ? { sessionId } : { sessionId, path },
      ),
    readWorkspaceFile: (sessionId, path) =>
      request("readWorkspaceFile", { sessionId, path }),
    openExternal: async (url) => {
      await request("openExternal", { url });
    },
    chooseWorkspace: () => request("chooseWorkspace"),
    exportSession: (sessionId) => request("exportSession", { sessionId }),
    cancelSession: (sessionId) => request("cancelSession", { sessionId }),
    async startRun(input) {
      starting++;
      try {
        return await request("startRun", { input });
      } finally {
        starting--;
        setTimeout(deliver, 0);
      }
    },
    cancelRun: async (runId) => {
      await request("cancelRun", { runId });
    },
    setRunPermission: (runId, permission) =>
      request("setRunPermission", { runId, permission }),
    steerRun: async (runId, prompt, images) => {
      await request("steerRun", {
        runId,
        prompt,
        ...(images?.length ? { images } : {}),
      });
    },
    answerApproval: async (runId, approvalId, approved) => {
      await request("answerApproval", { runId, approvalId, approved });
    },
    onEvent(listener) {
      listeners.add(listener);
      setTimeout(deliver, 0);
      return () => {
        listeners.delete(listener);
      };
    },
  } satisfies ForgeBridge);
}
