import {
  type AsyncTaskService,
  type ModelProvider,
  type Permission,
  type SessionId,
  narrowestPermission,
  redactMemoryText,
} from "../shared";

import type { openMemoryStore, openSessionStore } from "../store";

import { type MemoryToolScope, createMemoryToolRegistry } from "../tools";
import { forgeMemory } from "./forge-memory";

export type HarnessMemoryToolDeps = {
  store: Awaited<ReturnType<typeof openSessionStore>>;
  memories: Awaited<ReturnType<typeof openMemoryStore>>;
  memoryScope?: MemoryToolScope;
  getAsyncTasks: () => Promise<AsyncTaskService>;
  /**
   * Only sessions which actually launch retained async receipts enter this map.
   * Later runs replace the reader so pending commits observe current grants.
   */
  asyncPermissions: Map<SessionId, { read: () => Permission; tasks: number }>;
};

/**
 * Memory tools for one run, including background forge_memory receipts whose
 * effective permission can only narrow while they are pending.
 */
export const createHarnessMemoryTools = (
  {
    store,
    memories,
    memoryScope,
    getAsyncTasks,
    asyncPermissions,
  }: HarnessMemoryToolDeps,
  provider: ModelProvider,
  apiKey: string,
) =>
  createMemoryToolRegistry(memories, {
    redactValues: [apiKey],
    ...(memoryScope ? { scope: memoryScope } : {}),
    forge: (input, toolContext) =>
      forgeMemory(input, {
        sessions: store,
        memories,
        provider,
        context: toolContext,
        secrets: [apiKey],
      }),
    background: async (input, toolContext) => {
      const current = await store.get(toolContext.sessionId);
      // Wake the primary session, also for nested children.
      let main = current;
      for (let hops = 0; main.parentSessionId && hops < 8; hops++)
        main = await store.get(main.parentSessionId);
      const service = await getAsyncTasks();
      // Only ever narrows across reads, so a pending commit cannot widen.
      let ceiling: Permission = toolContext.permission;
      const owner = asyncPermissions.get(main.id) ?? {
        read: () => toolContext.permission,
        tasks: 0,
      };
      owner.tasks++;
      asyncPermissions.set(main.id, owner);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (--owner.tasks === 0) asyncPermissions.delete(main.id);
      };
      try {
        return await service.start({
          tool: "forge_memory",
          sessionId: current.id,
          wakeSessionId: main.id,
          resume: {
            model: main.model,
            permission: toolContext.permission,
            ...(main.providerSourceId
              ? { providerSourceId: main.providerSourceId }
              : {}),
            ...(main.routeGroupId ? { routeGroupId: main.routeGroupId } : {}),
          },
          signal: toolContext.signal,
          redact: (text) => redactMemoryText(text, [apiKey]),
          onSettled: release,
          execute: async (signal, onModelUsage) => {
            const context = {
              ...toolContext,
              signal,
              onModelUsage,
              // No late callbacks into a disposed run's writer/approval queue.
              approve: async () => false,
              onEvent: () => {},
              get permission() {
                ceiling = narrowestPermission(
                  ceiling,
                  toolContext.permission,
                  owner.read(),
                );
                return ceiling;
              },
            };
            return {
              content: JSON.stringify(
                await forgeMemory(input, {
                  sessions: store,
                  memories,
                  provider,
                  context,
                  current,
                  secrets: [apiKey],
                }),
              ),
              isError: false,
            };
          },
        });
      } catch (error) {
        release();
        throw error;
      }
    },
  });
