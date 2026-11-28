import { rm, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type MemoryStore, type ProjectId, projectIdSchema } from "../shared";
import { openMemoryStore, projectMemoryDirectory } from "../store";

export interface ProjectMemoryPool {
  resolve(projectId?: ProjectId): Promise<MemoryStore>;
  closeProject(projectId: ProjectId): Promise<void>;
  deleteProjectMemory(projectId: ProjectId): Promise<void>;
  closeProjectStores(): Promise<void>;
}

/**
 * Resolves either the global MemoryStore (for standalone sessions) or a
 * project-scoped SQLite MemoryStore under `<stateDir>/projects/<projectId>/memory`.
 * Project memories are opened lazily and kept strictly separate from global memory.
 */
export function createProjectMemoryPool(
  stateDirectory: string,
  globalMemories: MemoryStore,
): ProjectMemoryPool {
  const stores = new Map<ProjectId, Promise<MemoryStore>>();

  const resolveStore = (projectId?: ProjectId): Promise<MemoryStore> => {
    if (projectId === undefined) return Promise.resolve(globalMemories);
    const id = projectIdSchema.parse(projectId);
    const existing = stores.get(id);
    if (existing) return existing;
    const opening = openMemoryStore(
      projectMemoryDirectory(stateDirectory, id),
    ).catch((error) => {
      if (stores.get(id) === opening) stores.delete(id);
      throw error;
    });
    stores.set(id, opening);
    return opening;
  };

  const closeProject = async (projectId: ProjectId): Promise<void> => {
    const id = projectIdSchema.parse(projectId);
    const pending = stores.get(id);
    if (!pending) return;
    stores.delete(id);
    try {
      const store = await pending;
      await store.close();
    } catch {
      /* Failed opens hold no open SQLite handle. */
    }
  };

  const deleteProjectMemory = async (projectId: ProjectId): Promise<void> => {
    const id = projectIdSchema.parse(projectId);
    await closeProject(id);
    const memoryDir = projectMemoryDirectory(stateDirectory, id);
    await rm(memoryDir, { recursive: true, force: true });
    // Remove the now-empty `<stateDir>/projects/<projectId>` directory if nothing else lives there.
    try {
      await rmdir(dirname(memoryDir));
    } catch {
      /* Ignore ENOENT or ENOTEMPTY. */
    }
  };

  const closeProjectStores = async (): Promise<void> => {
    const entries = [...stores.values()];
    stores.clear();
    await Promise.allSettled(
      entries.map(async (pending) => {
        const store = await pending;
        await store.close();
      }),
    );
  };

  return {
    resolve: resolveStore,
    closeProject,
    deleteProjectMemory,
    closeProjectStores,
  };
}
