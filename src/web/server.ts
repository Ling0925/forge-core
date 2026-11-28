import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { resolveStateDirectory } from "../core";
import { EventRing, createRuntimeHub } from "../host";
import {
  type AuthorizedDevice,
  type DeviceAuthorization,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_MAX_BYTES,
  type HarnessService,
  type RpcRequest,
  type RpcResponse,
  type RuntimeHost,
  type SessionSnapshot,
  htmlPreviewRequestSchema,
  htmlPreviewResponseSchema,
  paginateSession,
  pairingExchangeSchema,
  rpcRequestSchema,
  sessionOriginWorkspace,
  workspaceBrowseRequestSchema,
} from "../shared";

import { openDeviceAuthorization } from "../store";
import {
  BUILD_HEADERS,
  applyBuildHeaders,
  coreBuildDiagnostics,
} from "./build-info";
import { hostAuthority } from "./endpoint";
import {
  HtmlPreviewStore,
  PreviewFileError,
  readPreviewFile,
} from "./html-preview";
import { SessionDeltaCache } from "./session-delta";
import { createStaticRenderer } from "./static";
import { WorkspaceBrowseError, browseWorkspaceDirectory } from "./workspaces";

const MAX_BODY = 1024 * 1024;
const MAX_RPC_BODY = 16 * 1024 * 1024;
// JSON escaping can expand a byte to six ASCII bytes; the decoded document is
// independently limited before it enters the bounded preview store.
const MAX_PREVIEW_BODY = 6 * HTML_PREVIEW_MAX_BYTES + 1024;
const LEASE_MS = 20_000;
const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const ackSchema = z.object({ cursor: z.number().int().nonnegative() }).strict();
const previewPathSchema = z
  .object({ path: z.string().min(1).max(4096) })
  .strict()
  .readonly();
const previewDocumentSchema = z
  .object({ id: z.string().regex(/^[0-9a-f]{48}$/) })
  .strict()
  .readonly();
const desktopOnly = new Set([
  "chooseWorkspace",
  "openExternal",
  "exportSession",
  "savePublishedFile",
]);
const superAgentMethods = new Set<RpcRequest["method"]>([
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
]);

async function body(
  request: IncomingMessage,
  limit = MAX_BODY,
): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function writeJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

interface WebHostOptions {
  /** Personal LAN access is direct by default. false is reserved for custom authenticated hosts. */
  trustedLan?: boolean;
  authorization?: DeviceAuthorization;
  stateDir?: string;
  workspace: string;
  host: string;
  port: number;
  /**
   * `true` (default) is the single-workspace Web/standalone behavior: sessions
   * and launches must belong to the launch workspace. `false` is the desktop
   * multi-workspace mode where the same service already governs many projects.
   */
  restrictWorkspace?: boolean;
  /** Built renderer (`dist/renderer`) served for packaged LAN hosting. */
  rendererRoot?: string;
}

/**
 * HTTP/WebSocket front end over one shared controller runtime.
 *
 * The runtime is injected when a desktop worker already owns it (LAN hosting);
 * otherwise this host creates and owns it. `close()` only stops publishing and
 * never cancels accepted tasks. Explicit `dispose()` also stops an owned runtime;
 * an injected runtime always remains its caller's responsibility.
 */
export async function createWebHost(
  options: WebHostOptions &
    (
      | { service: HarnessService; runtime?: undefined }
      | { runtime: RuntimeHost; service?: undefined }
    ),
) {
  const trustedLan = options.trustedLan !== false;
  const restrictWorkspace = options.restrictWorkspace !== false;
  const requested = resolve(options.workspace);
  // The restricted mode keeps the original strict realpath contract; the
  // multi-workspace mode must still start if the launch folder was renamed.
  const workspace = restrictWorkspace
    ? await realpath(requested)
    : await realpath(requested).catch(() => requested);
  const sessionDeltas = new SessionDeltaCache();
  const previews = new HtmlPreviewStore();
  const renderer = options.rendererRoot
    ? await createStaticRenderer({ rendererRoot: options.rendererRoot })
    : undefined;
  const authorization = trustedLan
    ? undefined
    : (options.authorization ??
      (await openDeviceAuthorization({
        directory: resolveStateDirectory(options.stateDir),
      })));
  const ownsAuthorization = !trustedLan && options.authorization === undefined;
  const authority = hostAuthority(options.host, options.port);
  const origin = `http://${authority}`;
  const events = new EventRing(5000, MAX_EVENT_BYTES);
  interface Client {
    socket: WebSocket | undefined;
    heartbeat: number;
    lastSeen: number;
    deviceId: string | undefined;
    lastSent: number;
    pumping: boolean;
    pending: boolean;
  }
  const clients = new Map<string, Client>();
  let pairingsInFlight = 0;
  let upgradesInFlight = 0;
  const requestIds = new Set<string>();
  const injected = options.runtime;
  const runtime: RuntimeHost = injected ?? createRuntimeHub(options.service);
  const ownsRuntime = injected === undefined;
  let superAgentEvents = Promise.resolve();
  const unsubscribe = runtime.subscribe((message) => {
    if (message.kind !== "event") return;
    const append = () => {
      const entry = events.append(message.data);
      sendEvents(`[${entry.json}]`);
    };
    if (
      restrictWorkspace &&
      "type" in message.data &&
      message.data.type.startsWith("superagent_")
    ) {
      const match = superAgentInWorkspace();
      superAgentEvents = superAgentEvents.then(async () => {
        if ((await match) === true) append();
      });
    } else append();
  });
  const sendTo = (
    socket: WebSocket,
    batch: string,
    cursor = events.cursor,
  ): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_EVENT_BYTES) {
      socket.terminate();
      return;
    }
    socket.send(`{"cursor":${cursor},"events":${batch}}`, (error) => {
      if (error) socket.terminate();
    });
  };
  const validHost = (request: IncomingMessage): boolean =>
    request.headers.host === authority;
  const server = createServer();
  let stopped = false;
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    perMessageDeflate: false,
  });
  const credentialOf = (request: IncomingMessage): string | undefined => {
    const headers = request.rawHeaders.filter(
      (_value, index) =>
        index % 2 === 0 &&
        request.rawHeaders[index]?.toLowerCase() === "authorization",
    );
    if (headers.length > 1) return undefined;
    const bearer = request.headers.authorization;
    const cookies = (request.headers.cookie ?? "")
      .split(";")
      .map((item) => item.trim())
      .filter((item) => item.startsWith("forge_device="));
    if (cookies.length > 1 || (bearer && cookies.length)) return undefined;
    if (bearer)
      return /^Bearer [A-Za-z0-9_.-]+$/.test(bearer)
        ? bearer.slice(7)
        : undefined;
    return cookies[0]?.slice("forge_device=".length);
  };
  const authenticate = (
    request: IncomingMessage,
  ): Promise<AuthorizedDevice | undefined> =>
    authorization?.verify(credentialOf(request) ?? "") ??
    Promise.resolve(undefined);
  const removeClient = (id: string, client: Client) => {
    client.socket?.terminate();
    if (clients.get(id) === client) clients.delete(id);
  };
  const sweep = async () => {
    if (!authorization) return;
    const checks = new Map<string, Promise<boolean>>();
    await Promise.all(
      [...clients].map(async ([id, client]) => {
        if (!client.deviceId) {
          removeClient(id, client);
          return;
        }
        let check = checks.get(client.deviceId);
        if (!check) {
          check = authorization
            .isAuthorized(client.deviceId)
            .catch(() => false);
          checks.set(client.deviceId, check);
        }
        if (!(await check)) removeClient(id, client);
      }),
    );
  };
  const unsubscribeAuthorization = authorization?.subscribe(sweep);
  // One coalescing pump per page, backed by the bounded shared replay ring.
  // Never create an unbounded queue of auth checks/event copies for a slow client.
  const pump = (id: string, client: Client) => {
    client.pending = true;
    if (client.pumping || !authorization) return;
    client.pumping = true;
    void (async () => {
      while (client.pending && clients.get(id) === client && client.socket) {
        client.pending = false;
        const socket = client.socket;
        if (
          !client.deviceId ||
          !(await authorization.isAuthorized(client.deviceId))
        ) {
          removeClient(id, client);
          return;
        }
        if (clients.get(id) !== client || client.socket !== socket) continue;
        if (client.lastSent < events.oldest - 1) {
          socket.close(4009, "Event history expired");
          return;
        }
        const cursor = events.cursor;
        const batch = `[${events
          .after(client.lastSent, cursor)
          .map((entry) => entry.json)
          .join(",")}]`;
        sendTo(socket, batch, cursor);
        client.lastSent = cursor;
      }
    })()
      .catch(() => removeClient(id, client))
      .finally(() => {
        client.pumping = false;
        if (client.pending && clients.get(id) === client && client.socket)
          pump(id, client);
      });
  };
  function sendEvents(batch: string): void {
    for (const [id, client] of clients)
      if (client.socket) {
        if (trustedLan) sendTo(client.socket, batch);
        else pump(id, client);
      }
  }
  // Keep both event and Vite HMR sockets restricted to the launch origin.
  server.on("upgrade", (request, socket, head) => {
    if (stopped || !validHost(request) || request.headers.origin !== origin) {
      socket.destroy();
      return;
    }
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname !== "/api/events") return;
    if (upgradesInFlight >= 16) {
      socket.destroy();
      return;
    }
    upgradesInFlight++;
    void (async () => {
      const device = trustedLan ? undefined : await authenticate(request);
      if (stopped || (!trustedLan && !device)) {
        socket.destroy();
        return;
      }
      const requestedClient = url.searchParams.get("clientId");
      const client = requestedClient ? clients.get(requestedClient) : undefined;
      const rawCursor = url.searchParams.get("cursor");
      const cursor = rawCursor === null ? Number.NaN : Number(rawCursor);
      const oldest = events.oldest;
      if (
        !client ||
        (!trustedLan && client.deviceId !== device?.id) ||
        !Number.isSafeInteger(cursor) ||
        cursor < oldest - 1 ||
        cursor > events.cursor ||
        request.headers["sec-websocket-protocol"] ||
        socket.destroyed
      ) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        client.socket?.close(4000, "Connection replaced");
        client.socket = ws;
        client.heartbeat = Date.now();
        client.lastSeen = Date.now();
        client.lastSent = cursor;
        const owner = requestedClient;
        const ownsConnection = () =>
          (owner ? clients.get(owner) : undefined)?.socket === ws;
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          if (client.socket === ws) client.socket = undefined;
        });
        ws.on("pong", () => {
          if (!ownsConnection()) return;
          client.heartbeat = Date.now();
          client.lastSeen = Date.now();
        });
        ws.on("message", (data, binary) => {
          if (!ownsConnection()) return;
          try {
            const ack = ackSchema.parse(JSON.parse(data.toString()));
            if (binary || ack.cursor > events.cursor)
              return ws.close(1008, "Invalid cursor");
            client.lastSeen = Date.now();
          } catch {
            ws.close(1008, "Invalid acknowledgement");
          }
        });
        if (trustedLan)
          sendTo(
            ws,
            `[${events
              .after(cursor)
              .map((entry) => entry.json)
              .join(",")}]`,
          );
        else if (owner) pump(owner, client);
      });
    })()
      .catch(() => socket.destroy())
      .finally(() => {
        upgradesInFlight--;
      });
  });
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [id, client] of clients) {
      if (client.socket) {
        if (now - client.heartbeat > LEASE_MS) client.socket.terminate();
        else if (client.socket.readyState === WebSocket.OPEN)
          client.socket.ping();
      }
      if (now - client.lastSeen > 12 * 60 * 60 * 1000) clients.delete(id);
    }
  }, 5000);
  heartbeat.unref();

  // Authorization probes are ordinary runtime reads with their own ids; they
  // never reuse a page request id, so the no-replay contract is untouched.
  const snapshotOf = async (
    sessionId: Parameters<HarnessService["getSession"]>[0],
  ) => {
    const response = await runtime
      .request({
        id: randomUUID(),
        method: "getSession",
        sessionId,
      } as RpcRequest)
      .catch(() => undefined);
    return response?.ok && response.method === "getSession"
      ? (response.result as SessionSnapshot)
      : undefined;
  };
  const projectOf = async (
    projectId: import("../shared").ProjectId,
  ): Promise<import("../shared").Project | undefined> => {
    const response = await runtime
      .request({
        id: randomUUID(),
        method: "getProject",
        projectId,
      } as RpcRequest)
      .catch(() => undefined);
    return response?.ok && response.method === "getProject"
      ? (response.result as import("../shared").Project)
      : undefined;
  };
  const inWorkspace = async (candidate: string): Promise<boolean> => {
    try {
      return (await realpath(resolve(candidate))) === workspace;
    } catch {
      return false;
    }
  };
  const belongsToWorkspace = (
    session: Pick<
      SessionSnapshot,
      "workspace" | "originWorkspace" | "agentWorktree"
    >,
  ): Promise<boolean> => inWorkspace(sessionOriginWorkspace(session));
  const superAgentInWorkspace = async (): Promise<boolean | undefined> => {
    const response = await runtime
      .request({ id: randomUUID(), method: "getSuperAgentState" })
      .catch(() => undefined);
    return response?.ok && response.method === "getSuperAgentState"
      ? inWorkspace(response.result.workspace)
      : undefined;
  };

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ): Promise<void> {
    const abort = new AbortController();
    const disconnected = () => abort.abort();
    response.once("close", disconnected);
    response.once("finish", () => response.off("close", disconnected));
    let device: AuthorizedDevice | undefined;
    let protectedRequest = false;
    const authorized = async () => {
      if (stopped) return false;
      if (trustedLan) return true;
      const valid =
        !!device && (await authorization?.isAuthorized(device.id)) === true;
      return !stopped && valid;
    };
    const json = async (
      target: ServerResponse,
      status: number,
      value: unknown,
    ): Promise<void> => {
      if (protectedRequest && status < 400 && !(await authorized())) {
        target.removeHeader("X-Forge-Snapshot");
        for (const name of Object.values(BUILD_HEADERS))
          target.removeHeader(name);
        return writeJson(target, 401, {
          error: "Device authorization required",
        });
      }
      writeJson(target, status, value);
    };
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    if (stopped) return json(response, 503, { error: "Listener stopped" });
    if (!validHost(request))
      return json(response, 403, { error: "Unexpected host" });
    const path = request.url?.split("?")[0];
    // Read-only build diagnosis. Same Host/Origin boundary as every other API
    // path, but GET and no body, so a page can poll it without an RPC request.
    // Nothing here is path-, workspace- or secret-derived.
    if (path === "/api/version") {
      // A same-origin page GET carries no Origin, so absence is allowed; any
      // Origin that is present must be the launch origin, and the Host check
      // above still rejects DNS rebinding.
      if (
        request.method !== "GET" ||
        (request.headers.origin !== undefined &&
          request.headers.origin !== origin)
      )
        return json(response, 403, { error: "Same-origin GET required" });
      // Custom authenticated hosts keep the same device gate as every other
      // API path; the answer itself is still only a build id and timestamp.
      if (!trustedLan) {
        device = await authenticate(request);
        if (!(await authorized()))
          return json(response, 401, {
            error: "Device authorization required",
          });
      }
      const snapshot = await coreBuildDiagnostics.snapshot();
      applyBuildHeaders(response, snapshot);
      return json(response, 200, {
        running: snapshot.running,
        disk: snapshot.disk,
        restartRequired: snapshot.restartRequired,
      });
    }
    if (path?.startsWith("/api/")) {
      if (
        request.method !== "POST" ||
        request.headers.origin !== origin ||
        !request.headers["content-type"]?.startsWith("application/json")
      ) {
        return json(response, 403, { error: "Same-origin JSON POST required" });
      }
      if (path === "/api/pair") {
        if (!authorization || pairingsInFlight >= 8)
          return json(response, 503, { error: "Pairing unavailable" });
        pairingsInFlight++;
        try {
          const input = pairingExchangeSchema.parse(await body(request, 1024));
          const result = await authorization.exchange(input.token);
          response.setHeader(
            "Set-Cookie",
            `forge_device=${result.credential}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
          );
          return json(response, 200, result);
        } catch {
          return json(response, 401, {
            error: "Pairing unavailable or expired",
          });
        } finally {
          pairingsInFlight--;
        }
      }
      device = trustedLan ? undefined : await authenticate(request);
      if (!trustedLan && !device)
        return json(response, 401, { error: "Device authorization required" });
      protectedRequest = true;
      try {
        const input = await body(
          request,
          path === "/api/rpc"
            ? MAX_RPC_BODY
            : path === "/api/preview"
              ? MAX_PREVIEW_BODY
              : MAX_BODY,
        );
        if (!(await authorized()))
          return json(response, 401, {
            error: "Device authorization required",
          });
        if (path === "/api/connect") {
          if (clients.size >= 1024)
            return json(response, 503, {
              error: "Page connection limit reached",
            });
          const clientId = randomUUID();
          clients.set(clientId, {
            socket: undefined,
            deviceId: device?.id,
            lastSent: events.cursor,
            pumping: false,
            pending: false,
            heartbeat: 0,
            lastSeen: Date.now(),
          });
          const build = await coreBuildDiagnostics.snapshot();
          applyBuildHeaders(response, build);
          return json(response, 200, {
            workspace,
            restrictWorkspace,
            cursor: events.cursor,
            clientId,
            recovery: runtime.recoveryEvents(),
          });
        }
        const requestedClient = request.headers["x-forge-client"];
        const client =
          typeof requestedClient === "string"
            ? clients.get(requestedClient)
            : undefined;
        if (
          !requestedClient ||
          !client ||
          (!trustedLan && client.deviceId !== device?.id)
        )
          return json(response, 410, {
            error: "Page connection expired. Reload to reconnect.",
          });
        if (path === "/api/events") {
          return json(response, 426, {
            error: "WebSocket required; reload the page.",
          });
        }
        if (path === "/api/connection") {
          const { cursor } = ackSchema.parse(input);
          const oldest = events.oldest;
          client.lastSeen = Date.now();
          // Reconnect status keeps the same static build facts, so a page that
          // resumes an old connection still notices a rebuilt Core.
          applyBuildHeaders(response, await coreBuildDiagnostics.snapshot());
          return json(response, 200, {
            resumable: cursor >= oldest - 1 && cursor <= events.cursor,
          });
        }
        if (path === "/api/preview") {
          const { html } = htmlPreviewRequestSchema.parse(input);
          client.lastSeen = Date.now();
          return json(
            response,
            200,
            htmlPreviewResponseSchema.parse({ url: previews.put(html) }),
          );
        }
        if (path === "/api/preview/file") {
          // The preview protocol carries a workspace-relative path but no
          // session id, so a multi-workspace host cannot tell which project a
          // page means. Refuse rather than silently read the launch project.
          if (!restrictWorkspace)
            return json(response, 403, {
              error:
                "File previews are not available while hosting multiple workspaces; attach the file to the conversation instead.",
            });
          const { path: relative } = previewPathSchema.parse(input);
          client.lastSeen = Date.now();
          let html: string;
          try {
            html = await readPreviewFile(workspace, relative);
          } catch (error) {
            if (error instanceof PreviewFileError)
              return json(response, error.status, { error: error.message });
            return json(response, 404, {
              error: "The file is not available for preview.",
            });
          }
          return json(
            response,
            200,
            htmlPreviewResponseSchema.parse({ url: previews.put(html) }),
          );
        }
        // Read-only server directory browsing for multi-workspace hosts. The
        // restricted host already answers with its own single workspace, so it
        // must never enumerate the filesystem.
        if (path === "/api/workspaces/browse") {
          if (restrictWorkspace)
            return json(response, 403, {
              error:
                "Directory browsing is not available while hosting a single workspace.",
            });
          const browse = workspaceBrowseRequestSchema.safeParse(input);
          if (!browse.success)
            return json(response, 400, { error: "Expected an absolute path." });
          client.lastSeen = Date.now();
          try {
            return json(
              response,
              200,
              await browseWorkspaceDirectory(workspace, browse.data.path),
            );
          } catch (error) {
            if (error instanceof WorkspaceBrowseError)
              return json(response, error.status, { error: error.message });
            return json(response, 500, {
              error: "The directory could not be listed.",
            });
          }
        }
        // Address discovery only: a paired page learns the origin it is already
        // talking to. There is no password, token or secret in this response.
        if (path === "/api/pairing") {
          client.lastSeen = Date.now();
          return json(response, 200, { url: origin, workspace });
        }
        if (path !== "/api/rpc")
          return json(response, 404, { error: "Not found" });
        const parsed = rpcRequestSchema.safeParse(input);
        if (!parsed.success)
          return json(response, 400, { error: "Invalid RPC request" });
        const rpc = parsed.data;
        if (desktopOnly.has(rpc.method))
          return json(response, 403, { error: "Desktop-only operation" });
        let authorizedSnapshot: SessionSnapshot | undefined;
        if (restrictWorkspace) {
          if (
            superAgentMethods.has(rpc.method) &&
            (await superAgentInWorkspace()) === false
          )
            return json(response, 200, {
              id: rpc.id,
              method: rpc.method,
              ok: false,
              error: {
                code: "not_found",
                message: "Super-agent is disabled on this host.",
                retryable: false,
              },
            } satisfies RpcResponse);
          const sessionIdOf = ():
            | Parameters<HarnessService["getSession"]>[0]
            | undefined => {
            if (rpc.method === "startRun") return rpc.input.sessionId;
            if (rpc.method === "enqueueInput") return rpc.input.input.sessionId;
            // Browser control carries its session in `input`; a top-level-only
            // check would let a page drive a session from another workspace.
            if (rpc.method === "browser") return rpc.input.sessionId;
            return "sessionId" in rpc ? rpc.sessionId : undefined;
          };
          if (rpc.method === "getDispatcherSession") {
            const targetWorkspace = rpc.workspace ?? workspace;
            if (!(await inWorkspace(targetWorkspace)))
              return json(response, 403, {
                error: "This server is restricted to its launch workspace",
              });
          }
          if (rpc.method === "createSession") {
            const targetWorkspace =
              rpc.input.workspace ??
              (rpc.input.projectId
                ? (await projectOf(rpc.input.projectId))?.primaryWorkspace
                : undefined);
            if (!targetWorkspace || !(await inWorkspace(targetWorkspace)))
              return json(response, 403, {
                error: "This server is restricted to its launch workspace",
              });
          }
          if (
            rpc.method === "saveProject" &&
            !(await inWorkspace(rpc.input.project.primaryWorkspace))
          )
            return json(response, 403, {
              error: "This server is restricted to its launch workspace",
            });
          if (rpc.method === "getProject" || rpc.method === "removeProject") {
            const projectId =
              rpc.method === "getProject" ? rpc.projectId : rpc.input.projectId;
            const project = await projectOf(projectId);
            if (!project || !(await inWorkspace(project.primaryWorkspace)))
              return json(response, 403, {
                error: "Project belongs to another workspace",
              });
          }
          const id = sessionIdOf();
          if (id !== undefined) {
            const session = await snapshotOf(id);
            if (!session)
              return json(response, 403, {
                error: "The session could not be authorized",
              });
            authorizedSnapshot = session;
            if (!(await belongsToWorkspace(session)))
              return json(response, 403, {
                error: "Session belongs to another workspace",
              });
          }
        }
        // Workspace lookups above yield: recheck device and page ownership before any effects.
        if (!(await authorized()))
          return json(response, 401, {
            error: "Device authorization required",
          });
        if (
          typeof requestedClient !== "string" ||
          clients.get(requestedClient) !== client
        )
          return json(response, 410, {
            error: "Page connection expired; request not executed",
          });
        client.lastSeen = Date.now();
        if (
          rpc.method === "startRun" &&
          (client.socket?.readyState !== WebSocket.OPEN ||
            Date.now() - client.heartbeat > LEASE_MS)
        )
          return json(response, 409, {
            error: "Event connection expired. Reload before starting a run.",
          });
        if (requestIds.has(rpc.id))
          return json(response, 409, {
            error: "Duplicate request; not replayed",
          });
        requestIds.add(rpc.id);
        const oldestRequest = requestIds.values().next().value;
        if (requestIds.size > 8192 && oldestRequest)
          requestIds.delete(oldestRequest);
        // This host serves the Web chat UI: stamp runs it starts or queues with
        // the trusted uiHost marker so Core registers the chart tool and the
        // fence prompt. A page cannot clear it (strict schema drops nothing
        // here; the server overwrites) and the CLI never sets it.
        const forwarded: RpcRequest =
          rpc.method === "getDispatcherSession" && rpc.workspace === undefined
            ? { ...rpc, workspace }
            : rpc.method === "startRun"
              ? { ...rpc, input: { ...rpc.input, uiHost: "web" as const } }
              : rpc.method === "enqueueInput"
                ? {
                    ...rpc,
                    input: {
                      ...rpc.input,
                      input: { ...rpc.input.input, uiHost: "web" as const },
                    },
                  }
                : rpc;
        const result: RpcResponse =
          rpc.method === "getSession" && authorizedSnapshot
            ? {
                id: rpc.id,
                ok: true,
                method: rpc.method,
                result: authorizedSnapshot,
              }
            : rpc.method === "getSessionPage" && authorizedSnapshot
              ? {
                  id: rpc.id,
                  ok: true,
                  method: rpc.method,
                  result: paginateSession(authorizedSnapshot, rpc.page),
                }
              : await runtime.request(forwarded, abort.signal);
        if (result.ok && result.method === "getSession") {
          const base = request.headers["x-forge-snapshot"];
          const update = sessionDeltas.encode(
            result.result,
            typeof base === "string" ? base : undefined,
          );
          response.setHeader("X-Forge-Snapshot", update.revision);
          if (update.delta)
            return json(response, 200, {
              ...result,
              result: { sessionDelta: update.delta },
            });
        }
        if (
          result.ok &&
          result.method === "getHostState" &&
          restrictWorkspace
        ) {
          const visible = await Promise.all(
            result.result.runs.map(async (run) => {
              const session = await snapshotOf(run.sessionId);
              return session && (await belongsToWorkspace(session))
                ? run
                : undefined;
            }),
          );
          return json(response, 200, {
            ...result,
            result: { ...result.result, runs: visible.filter(Boolean) },
          });
        }
        if (
          result.ok &&
          result.method === "listSessions" &&
          restrictWorkspace
        ) {
          const visible = await Promise.all(
            result.result.map(belongsToWorkspace),
          );
          return json(response, 200, {
            ...result,
            result: result.result.filter((_session, index) => visible[index]),
          });
        }
        if (
          result.ok &&
          result.method === "listProjects" &&
          restrictWorkspace
        ) {
          const visible = await Promise.all(
            result.result.map((project) =>
              inWorkspace(project.primaryWorkspace),
            ),
          );
          return json(response, 200, {
            ...result,
            result: result.result.filter((_project, index) => visible[index]),
          });
        }
        return json(response, 200, result);
      } catch {
        return json(response, 400, {
          error:
            "The request could not be completed. Effects may be uncertain; inspect state before retrying.",
        });
      }
    }
    if (path === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (path === "/preview/document") {
      device = trustedLan ? undefined : await authenticate(request);
      if (!(await authorized()))
        return json(response, 401, { error: "Device authorization required" });
      const query = new URL(request.url ?? "/", origin).searchParams;
      const parsed = previewDocumentSchema.safeParse({ id: query.get("id") });
      const html = parsed.success ? previews.get(parsed.data.id) : undefined;
      if (html === undefined)
        return json(response, 404, { error: "Preview document expired" });
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": HTML_PREVIEW_CSP,
        // The workbench itself keeps DENY; only a preview document may be framed.
        "X-Frame-Options": "SAMEORIGIN",
      });
      response.end(html);
      return;
    }
    // The packaged React renderer, only from the build output directory.
    if (renderer && (await renderer.handle(request, response, origin))) return;
    // An unbuilt dev server may expose source modules through its fallback.
    if (!renderer && !trustedLan) {
      device = await authenticate(request);
      if (!(await authorized()))
        return json(response, 401, { error: "Device authorization required" });
    }
    next();
  }
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    stopped = true;
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeAuthorization?.();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    const listenerClosed = new Promise<void>((done) =>
      server.close(() => done()),
    );
    closing = (async () => {
      try {
        if (ownsAuthorization) await authorization?.close();
      } finally {
        await listenerClosed;
        clients.clear();
      }
    })();
    return closing;
  }
  let disposing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (!disposing)
      disposing = close().finally(async () => {
        if (ownsRuntime) await runtime.dispose();
      });
    return disposing;
  };
  return {
    server,
    handle,
    close,
    dispose,
    origin,
    workspace,
    runtime,
    ownsRuntime,
  };
}
