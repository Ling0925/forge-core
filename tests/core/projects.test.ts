import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness } from "../../src/core/harness";
import { createWorkerController } from "../../src/host/controller";
import {
  type HarnessService,
  type Message,
  type ModelProvider,
  type ProviderResponse,
  type ToolCall,
  type WorkerMessage,
  createTransportBridge,
  searchMemorySchema,
} from "../../src/shared";
import { openMemoryStore } from "../../src/store/memory";
import { createWorkspacePathGuard } from "../../src/store/path-guard";
import { projectMemoryDirectory } from "../../src/store/projects";
import { createWebHost } from "../../src/web/server";

let tempRoot = "";
let stateDir = "";
let dirA1 = "";
let dirA2 = "";
let dirB1 = "";
let outsideDir = "";
let activeHarnesses: HarnessService[] = [];

beforeEach(async () => {
  activeHarnesses = [];
  tempRoot = await mkdtemp(join(tmpdir(), "forge-projects-core-"));
  stateDir = join(tempRoot, "state");
  dirA1 = join(tempRoot, "proj-a-main");
  dirA2 = join(tempRoot, "proj-a-shared");
  dirB1 = join(tempRoot, "proj-b-main");
  outsideDir = join(tempRoot, "outside");
  await mkdir(dirA1, { recursive: true });
  await mkdir(dirA2, { recursive: true });
  await mkdir(dirB1, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(dirA1, "app.txt"), "primary-app-content\n", "utf8");
  await writeFile(join(dirA2, "lib.txt"), "shared-lib-content\n", "utf8");
  await writeFile(join(dirA2, ".env"), "SECRET_TOKEN=topsecret\n", "utf8");
  await writeFile(join(dirB1, "other.txt"), "project-b-content\n", "utf8");
  await writeFile(join(outsideDir, "secret.txt"), "outside-content\n", "utf8");
});

afterEach(async () => {
  for (const harness of activeHarnesses) {
    await harness.dispose();
  }
  activeHarnesses = [];
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function parseToolPayload(raw: string | undefined): Record<string, unknown> {
  const envelope = JSON.parse(raw ?? "{}") as { content?: string };
  return JSON.parse(envelope.content ?? "{}") as Record<string, unknown>;
}

function toolCall(name: string, args: unknown): ToolCall {
  return {
    id: `call_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function scriptedProvider(
  handler: (
    messages: readonly Message[],
    callIndex: number,
  ) => ProviderResponse | Promise<ProviderResponse>,
): ModelProvider {
  let index = 0;
  return {
    listModels: async () => ["test-model"],
    complete: async (messages) => {
      const system = messages[0]?.content ?? "";
      if (system.includes("Generate only a concise single-line task title")) {
        return { message: { role: "assistant", content: "Session Title" } };
      }
      return handler(messages, index++);
    },
  };
}

async function setupHarness(provider: ModelProvider): Promise<HarnessService> {
  const harness = await createHarness({
    stateDir,
    providerFactory: () => provider,
  });
  activeHarnesses.push(harness);
  await harness.updateSettings({
    settings: {
      baseUrl: "http://127.0.0.1:1/v1",
      model: "test-model",
      apiMode: "chat-completions",
    },
  });
  return harness;
}

describe("multi-folder workspace path guard", () => {
  it("allows relative paths only in primary root and absolute paths in additional roots while blocking symlinks and outside paths", async () => {
    const guard = await createWorkspacePathGuard(dirA1, [stateDir], [dirA2]);
    const realA1 = await realpath(dirA1);
    const realA2 = await realpath(dirA2);

    // Relative paths resolve strictly within primary root.
    expect(await guard.resolveRead("app.txt")).toBe(join(realA1, "app.txt"));
    await expect(
      guard.resolveRead("../proj-a-shared/lib.txt"),
    ).rejects.toMatchObject({ code: "OUTSIDE_WORKSPACE" });

    // Absolute paths within additional root resolve cleanly.
    expect(await guard.resolveRead(join(realA2, "lib.txt"))).toBe(
      join(realA2, "lib.txt"),
    );
    expect(await guard.resolveWrite(join(realA2, "created.txt"))).toBe(
      join(realA2, "created.txt"),
    );

    // Symlink inside additional root is still refused.
    await symlink(join(outsideDir, "secret.txt"), join(dirA2, "escape.txt"));
    await expect(
      guard.resolveRead(join(realA2, "escape.txt")),
    ).rejects.toMatchObject({ code: "SYMLINK" });

    // Paths outside all project roots are refused.
    await expect(
      guard.resolveRead(join(outsideDir, "secret.txt")),
    ).rejects.toMatchObject({ code: "OUTSIDE_WORKSPACE" });

    // Protected state dir is refused.
    await expect(guard.resolveRead(stateDir)).rejects.toMatchObject({
      code: "OUTSIDE_WORKSPACE",
    });
  });
});

describe("projects: isolated memory and multi-folder primary workspace", () => {
  it("isolates project long-term memory across projects and from global memory", async () => {
    const toolResults: Record<string, string> = {};
    let mode:
      | "writeA"
      | "searchB"
      | "writeB"
      | "searchGlobal"
      | "writeGlobal"
      | "searchA2" = "writeA";

    const provider = scriptedProvider((messages, _index) => {
      const last = messages.at(-1);
      if (last?.role === "tool") {
        toolResults[mode] = last.content;
        return { message: { role: "assistant", content: `done:${mode}` } };
      }
      if (mode === "writeA") {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              toolCall("update_memory", {
                tags: ["arch"],
                summary: "Project A uses event sourcing",
                details: "Only belongs to Project A.",
              }),
            ],
          },
        };
      }
      if (mode === "searchB") {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [toolCall("search_memory", {})],
          },
        };
      }
      if (mode === "writeB") {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              toolCall("update_memory", {
                tags: ["arch"],
                summary: "Project B uses monolith",
                details: "Only belongs to Project B.",
              }),
            ],
          },
        };
      }
      if (mode === "searchGlobal") {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [toolCall("search_memory", {})],
          },
        };
      }
      if (mode === "writeGlobal") {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              toolCall("update_memory", {
                tags: ["pref"],
                summary: "Global preference: concise replies",
                details: "Belongs to global memory only.",
              }),
            ],
          },
        };
      }
      return {
        message: {
          role: "assistant",
          content: "",
          tool_calls: [toolCall("search_memory", {})],
        },
      };
    });

    const harness = await setupHarness(provider);
    const projectA = await harness.saveProject!({
      project: {
        id: "proj-a",
        name: "Project A",
        primaryWorkspace: dirA1,
        additionalFolders: [dirA2],
      },
    });
    const projectB = await harness.saveProject!({
      project: {
        id: "proj-b",
        name: "Project B",
        primaryWorkspace: dirB1,
        additionalFolders: [],
      },
    });

    // Session created via projectId automatically uses primaryWorkspace.
    const sessionA1 = await harness.createSession({ projectId: projectA.id });
    expect(sessionA1.projectId).toBe("proj-a");
    expect(sessionA1.workspace).toBe(projectA.primaryWorkspace);

    // Passing an additional folder as workspace for a project session is rejected.
    await expect(
      harness.createSession({ projectId: projectA.id, workspace: dirA2 }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Fork preserves projectId.
    const forkedA = await harness.forkSession(sessionA1.id);
    expect(forkedA.projectId).toBe("proj-a");

    const sessionB = await harness.createSession({ projectId: projectB.id });
    // Global session (no projectId), even pointing at dirA1!
    const globalSession = await harness.createSession({ workspace: dirA1 });
    expect(globalSession.projectId).toBeUndefined();

    const runTurn = (sessionId: typeof sessionA1.id, prompt: string) =>
      harness.run(
        { sessionId, prompt, permission: "unrestricted" },
        () => {},
        async () => true,
        new AbortController().signal,
      );

    // 1. Write memory inside Project A.
    mode = "writeA";
    await runTurn(sessionA1.id, "remember A");

    // 2. Search memory inside Project B -> must NOT see Project A's memory.
    mode = "searchB";
    await runTurn(sessionB.id, "search B");
    expect(parseToolPayload(toolResults.searchB)).toMatchObject({ total: 0 });

    // 3. Write memory inside Project B.
    mode = "writeB";
    await runTurn(sessionB.id, "remember B");

    // 4. Search global memory (even in dirA1) -> must NOT see Project A or Project B!
    mode = "searchGlobal";
    await runTurn(globalSession.id, "search global");
    expect(parseToolPayload(toolResults.searchGlobal)).toMatchObject({
      total: 0,
    });

    // 5. Write global memory.
    mode = "writeGlobal";
    await runTurn(globalSession.id, "remember global");

    // 6. Another session in Project A sees ONLY Project A's memory (NOT Project B, NOT Global).
    mode = "searchA2";
    await runTurn(forkedA.id, "search A again");
    const searchA = parseToolPayload(toolResults.searchA2) as {
      total: number;
      hits: { summary: string }[];
    };
    expect(searchA.total).toBe(1);
    expect(searchA.hits[0]?.summary).toBe("Project A uses event sourcing");

    // Verify separate SQLite stores exist on disk with strict isolation.
    const globalStore = await openMemoryStore(stateDir);
    const projAStore = await openMemoryStore(
      projectMemoryDirectory(stateDir, "proj-a"),
    );
    const projBStore = await openMemoryStore(
      projectMemoryDirectory(stateDir, "proj-b"),
    );
    const emptyQuery = searchMemorySchema.parse({});
    try {
      expect(
        (await globalStore.search(emptyQuery)).hits.map((h) => h.summary),
      ).toEqual(["Global preference: concise replies"]);
      expect(
        (await projAStore.search(emptyQuery)).hits.map((h) => h.summary),
      ).toEqual(["Project A uses event sourcing"]);
      expect(
        (await projBStore.search(emptyQuery)).hits.map((h) => h.summary),
      ).toEqual(["Project B uses monolith"]);
    } finally {
      await globalStore.close();
      await projAStore.close();
      await projBStore.close();
    }

    // Removing project B with deleteMemory: true cleans up its SQLite directory.
    await harness.removeProject!({
      projectId: "proj-b",
      deleteMemory: true,
    });
    await expect(
      stat(projectMemoryDirectory(stateDir, "proj-b")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // Removing project A with deleteMemory: false retains memory and existing session STILL stays isolated from global memory.
    await harness.removeProject!({
      projectId: "proj-a",
      deleteMemory: false,
    });
    mode = "searchA2";
    await runTurn(sessionA1.id, "search A after removal");
    const afterRemoval = parseToolPayload(toolResults.searchA2) as {
      total: number;
      hits: { summary: string }[];
    };
    expect(afterRemoval.total).toBe(1);
    expect(afterRemoval.hits[0]?.summary).toBe("Project A uses event sourcing");
  });

  it("partitions forge_memory retrieval strictly between projects and global sessions even with scope=all", async () => {
    const synthesisInputs: string[] = [];
    let phase: "seed" | "forgeA" | "forgeGlobal" = "seed";

    const provider = scriptedProvider((messages) => {
      const system = messages[0]?.content ?? "";
      // Synthesis model request (no tools, JSON output)
      if (system.includes("Distill only the most useful durable facts")) {
        const userPayload = messages[1]?.content ?? "";
        synthesisInputs.push(userPayload);
        const parsed = JSON.parse(userPayload) as {
          evidence: { ref: string; text: string }[];
        };
        const firstRef = parsed.evidence[0]?.ref ?? "E1";
        return {
          message: {
            role: "assistant",
            content: JSON.stringify({
              memories: [
                {
                  tags: ["phoenix"],
                  summary:
                    phase === "forgeA"
                      ? "Project A phoenix fact"
                      : "Global phoenix fact",
                  details: parsed.evidence[0]?.text ?? "fact",
                  refs: [firstRef],
                },
              ],
            }),
          },
        };
      }
      if (phase === "seed") {
        return { message: { role: "assistant", content: "noted" } };
      }
      const last = messages.at(-1);
      if (last?.role === "tool") {
        return { message: { role: "assistant", content: "forged" } };
      }
      return {
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            toolCall("forge_memory", {
              query: "phoenix",
              keywords: ["phoenix"],
              scope: "all",
            }),
          ],
        },
      };
    });

    const harness = await setupHarness(provider);
    await harness.saveProject!({
      project: {
        id: "proj-a",
        name: "Project A",
        primaryWorkspace: dirA1,
        additionalFolders: [],
      },
    });
    await harness.saveProject!({
      project: {
        id: "proj-b",
        name: "Project B",
        primaryWorkspace: dirB1,
        additionalFolders: [],
      },
    });

    const sessionA = await harness.createSession({ projectId: "proj-a" });
    const sessionB = await harness.createSession({ projectId: "proj-b" });
    const globalSession = await harness.createSession({ workspace: dirA1 });

    const runTurn = (sessionId: typeof sessionA.id, prompt: string) =>
      harness.run(
        { sessionId, prompt, permission: "unrestricted" },
        () => {},
        async () => true,
        new AbortController().signal,
      );

    // Seed conversations across Project A, Project B, and Global with shared keyword "phoenix".
    phase = "seed";
    await runTurn(sessionA.id, "phoenix decision in ALPHA_ONLY_MARKER");
    await runTurn(sessionB.id, "phoenix decision in BETA_ONLY_MARKER");
    await runTurn(globalSession.id, "phoenix decision in GLOBAL_ONLY_MARKER");

    // Forge in Project A with scope=all -> must ONLY see ALPHA_ONLY_MARKER.
    phase = "forgeA";
    await runTurn(sessionA.id, "forge phoenix memory");
    expect(synthesisInputs[0]).toContain("ALPHA_ONLY_MARKER");
    expect(synthesisInputs[0]).not.toContain("BETA_ONLY_MARKER");
    expect(synthesisInputs[0]).not.toContain("GLOBAL_ONLY_MARKER");

    // Forge in Global with scope=all -> must ONLY see GLOBAL_ONLY_MARKER.
    phase = "forgeGlobal";
    await runTurn(globalSession.id, "forge global phoenix memory");
    expect(synthesisInputs[1]).toContain("GLOBAL_ONLY_MARKER");
    expect(synthesisInputs[1]).not.toContain("ALPHA_ONLY_MARKER");
    expect(synthesisInputs[1]).not.toContain("BETA_ONLY_MARKER");
  });

  it("allows reading, searching, creating, and editing files in additionalFolders while keeping primaryWorkspace as workspace", async () => {
    const realA1 = await realpath(dirA1);
    const realA2 = await realpath(dirA2);
    const realB1 = await realpath(dirB1);
    const observedTools: { name: string; result: string }[] = [];
    let capturedSystemPrompt = "";

    const steps = [
      toolCall("read_file", { path: "app.txt" }),
      toolCall("read_file", { path: join(realA2, "lib.txt") }),
      toolCall("edit_file", {
        path: join(realA2, "lib.txt"),
        old_text: "shared-lib-content",
        new_text: "updated-shared-lib",
      }),
      toolCall("make_directory", { path: join(realA2, "sub", "dir") }),
      toolCall("write_file", {
        path: join(realA2, "sub", "dir", "new.txt"),
        content: "created-in-extra\n",
      }),
      toolCall("search_files", {
        path: realA2,
        query: "updated-shared-lib",
      }),
      toolCall("read_file", { path: join(realA2, ".env") }),
      toolCall("read_file", { path: join(realB1, "other.txt") }),
    ];
    let stepIndex = 0;

    const provider = scriptedProvider((messages) => {
      if (!capturedSystemPrompt) {
        capturedSystemPrompt = messages[0]?.content ?? "";
      }
      const last = messages.at(-1);
      if (last?.role === "tool") {
        const previousStep = steps[stepIndex - 1];
        if (previousStep) {
          observedTools.push({
            name: previousStep.function.name,
            result: last.content,
          });
        }
      }
      const next = steps[stepIndex++];
      if (next) {
        return {
          message: { role: "assistant", content: "", tool_calls: [next] },
        };
      }
      return { message: { role: "assistant", content: "all checked" } };
    });

    const harness = await setupHarness(provider);
    await harness.saveProject!({
      project: {
        id: "multi",
        name: "Multi Folder",
        primaryWorkspace: dirA1,
        additionalFolders: [dirA2],
      },
    });
    const session = await harness.createSession({ projectId: "multi" });
    expect(session.workspace).toBe(realA1);

    const finished = await harness.run(
      {
        sessionId: session.id,
        prompt: "check folders",
        permission: "unrestricted",
      },
      () => {},
      async () => true,
      new AbortController().signal,
    );
    expect(finished.status).toBe("completed");

    // System prompt describes project, primary workspace, additional folders, and isolated memory.
    expect(capturedSystemPrompt).toContain('"Multi Folder"');
    expect(capturedSystemPrompt).toContain(
      `Primary workspace: ${JSON.stringify(realA1)}`,
    );
    expect(capturedSystemPrompt).toContain(realA2);
    expect(capturedSystemPrompt).toContain("isolated to project");

    // 1. Primary relative read succeeded.
    expect(parseToolPayload(observedTools[0]?.result).content).toContain(
      "primary-app-content",
    );
    // 2. Additional folder absolute read succeeded.
    expect(parseToolPayload(observedTools[1]?.result).content).toContain(
      "shared-lib-content",
    );
    // 3. Edit in additional folder succeeded.
    expect(parseToolPayload(observedTools[2]?.result)).toMatchObject({
      edited: true,
    });
    expect(await readFile(join(dirA2, "lib.txt"), "utf8")).toBe(
      "updated-shared-lib\n",
    );
    // 4 & 5. make_directory + write_file in additional folder succeeded.
    expect(parseToolPayload(observedTools[3]?.result)).toMatchObject({
      created: true,
    });
    expect(parseToolPayload(observedTools[4]?.result)).toMatchObject({
      written: true,
    });
    expect(await readFile(join(dirA2, "sub", "dir", "new.txt"), "utf8")).toBe(
      "created-in-extra\n",
    );
    // 6. search_files in additional folder found updated text.
    expect(
      (parseToolPayload(observedTools[5]?.result).matches as unknown[]).length,
    ).toBe(1);
    // 7. Sensitive file inside additional folder is still blocked.
    expect(String(parseToolPayload(observedTools[6]?.result).error)).toMatch(
      /Sensitive/i,
    );
    // 8. File outside project folders is still blocked.
    expect(String(parseToolPayload(observedTools[7]?.result).error)).toMatch(
      /OUTSIDE_WORKSPACE/,
    );

    // Workspace browsing helpers also allow browsing primary & additional folders.
    const extraListing = await harness.listWorkspaceEntries(session.id, realA2);
    expect(extraListing.workspace).toBe(realA2);
    expect(extraListing.entries.some((e) => e.name === "lib.txt")).toBe(true);
    const extraPreview = await harness.readWorkspaceFile(
      session.id,
      join(realA2, "lib.txt"),
    );
    expect(extraPreview.content).toContain("updated-shared-lib");
  });

  it("exposes project CRUD over worker controller / bridge and enforces restrictWorkspace in Web host", async () => {
    const provider = scriptedProvider(() => ({
      message: { role: "assistant", content: "ok" },
    }));
    const harness = await setupHarness(provider);

    // Bridge + WorkerController round-trip.
    const pending = new Map<string, (value: unknown) => void>();
    const listeners = new Set<(raw: unknown) => void>();
    const controller = createWorkerController(
      harness,
      (message: WorkerMessage) => {
        if (message.kind === "response") {
          const resolve = pending.get(message.response.id);
          if (resolve) {
            pending.delete(message.response.id);
            resolve(message.response);
          }
        } else if (message.kind === "event") {
          for (const listener of listeners) listener(message.data);
        }
      },
    );
    const bridge = createTransportBridge({
      request: (input) =>
        new Promise((resolve) => {
          pending.set(input.id, resolve);
          void controller.handle(input);
        }),
      onEvent: (listener) => {
        listeners.add(listener);
      },
    });

    const saved = await bridge.saveProject!({
      project: {
        id: "web-proj",
        name: "Web Project",
        primaryWorkspace: dirA1,
        additionalFolders: [dirA2],
      },
    });
    expect(saved.id).toBe("web-proj");
    expect((await bridge.listProjects!()).map((p) => p.id)).toEqual([
      "web-proj",
    ]);
    expect((await bridge.getProject!("web-proj")).name).toBe("Web Project");

    const session = await bridge.createSession({ projectId: "web-proj" });
    expect(session.projectId).toBe("web-proj");
    expect(session.workspace).toBe(saved.primaryWorkspace);

    // Web host with restrictWorkspace: true permits dirA1 projects and rejects dirB1 projects.
    const { createServer } = await import("node:net");
    const reservation = createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, "127.0.0.1", resolve),
    );
    const address = reservation.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP address");
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    );
    const hostOrigin = `http://127.0.0.1:${port}`;
    const web = await createWebHost({
      service: harness,
      workspace: dirA1,
      host: "127.0.0.1",
      port,
      restrictWorkspace: true,
    });
    web.server.on("request", (req, res) => {
      void web.handle(req, res, () => {
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      web.server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const connect = await fetch(`${hostOrigin}/api/connect`, {
        method: "POST",
        headers: {
          Origin: hostOrigin,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(connect.status).toBe(200);
      const { clientId } = (await connect.json()) as { clientId: string };
      const rpc = (body: unknown) =>
        fetch(`${hostOrigin}/api/rpc`, {
          method: "POST",
          headers: {
            Origin: hostOrigin,
            "Content-Type": "application/json",
            "X-Forge-Client": clientId,
          },
          body: JSON.stringify({ id: randomUUID(), ...(body as object) }),
        });

      // Allowed: listProjects filters to dirA1.
      const listed = await rpc({ method: "listProjects" });
      expect(listed.status).toBe(200);
      expect(
        ((await listed.json()) as { result: { id: string }[] }).result.map(
          (p) => p.id,
        ),
      ).toEqual(["web-proj"]);

      // Forbidden: saving a project whose primaryWorkspace is outside launch workspace dirA1.
      const forbidden = await rpc({
        method: "saveProject",
        input: {
          project: {
            id: "other-ws",
            name: "Other WS",
            primaryWorkspace: dirB1,
            additionalFolders: [],
          },
        },
      });
      expect(forbidden.status).toBe(403);
    } finally {
      await web.close();
    }

    const removed = await bridge.removeProject!({
      projectId: "web-proj",
      deleteMemory: true,
    });
    expect(removed.id).toBe("web-proj");
  });

  it("propagates projectId, isolated memory, and additionalFolders to spawned child agents", async () => {
    const realA2 = await realpath(dirA2);
    let childSearchPayload = "";
    let childReadPayload = "";
    let parentSpawned = false;
    let childStep = 0;

    const provider = scriptedProvider((messages) => {
      const system = messages[0]?.content ?? "";
      const last = messages.at(-1);
      const isChild = system.includes("Role: child agent.");

      if (!isChild) {
        if (!parentSpawned) {
          parentSpawned = true;
          return {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                toolCall("spawn_agent", {
                  task: "inspect project memory and additional folder",
                  ownership: "inspection",
                }),
              ],
            },
          };
        }
        return { message: { role: "assistant", content: "parent done" } };
      }

      // Child agent steps: search project memory, then read additional folder file.
      if (last?.role === "tool") {
        if (childStep === 1) childSearchPayload = last.content;
        if (childStep === 2) childReadPayload = last.content;
      }
      childStep++;
      if (childStep === 1) {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [toolCall("search_memory", {})],
          },
        };
      }
      if (childStep === 2) {
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              toolCall("read_file", { path: join(realA2, "lib.txt") }),
            ],
          },
        };
      }
      return { message: { role: "assistant", content: "child done" } };
    });

    const harness = await setupHarness(provider);
    await harness.saveProject!({
      project: {
        id: "child-proj",
        name: "Child Project",
        primaryWorkspace: dirA1,
        additionalFolders: [dirA2],
      },
    });
    // Seed global memory and project memory separately.
    const globalStore = await openMemoryStore(stateDir);
    const projStore = await openMemoryStore(
      projectMemoryDirectory(stateDir, "child-proj"),
    );
    try {
      await globalStore.update({
        tags: ["global"],
        summary: "Global only fact",
        details: "Must not appear in child-proj.",
      });
      await projStore.update({
        tags: ["proj"],
        summary: "Child project isolated fact",
        details: "Visible to child agent in child-proj.",
      });
    } finally {
      await globalStore.close();
      await projStore.close();
    }

    const parent = await harness.createSession({ projectId: "child-proj" });
    const result = await harness.run(
      { sessionId: parent.id, prompt: "delegate", permission: "unrestricted" },
      () => {},
      async () => true,
      new AbortController().signal,
    );
    expect(result.status).toBe("completed");

    // Verify child session persisted projectId.
    const allSessions = await harness.listSessions();
    const childSession = allSessions.find(
      (s) => s.parentSessionId === parent.id,
    );
    expect(childSession?.projectId).toBe("child-proj");

    // Verify child saw ONLY project memory (never global memory) and read additional folder.
    const parsedSearch = parseToolPayload(childSearchPayload) as {
      total: number;
      hits: { summary: string }[];
    };
    expect(parsedSearch.total).toBe(1);
    expect(parsedSearch.hits[0]?.summary).toBe("Child project isolated fact");
    expect(parseToolPayload(childReadPayload).content).toContain(
      "shared-lib-content",
    );
  });
});
