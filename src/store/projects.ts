import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  ForgeError,
  MAX_PROJECTS,
  type Project,
  type ProjectId,
  type ProjectStore,
  isSensitivePath,
  projectIdSchema,
  projectsSchema,
  removeProjectInputSchema,
  saveProjectInputSchema,
} from "../shared";

import { atomicJson, privateDirectory, readJson, storageError } from "./io";
import { fileLock } from "./lock";
import { createProtectedRootMatcher } from "./protected-roots";

const STORE_LIMIT = 1024 * 1024;

const storeSchema = z
  .object({
    version: z.literal(1),
    nextRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    projects: projectsSchema,
  })
  .strict();

type StoredProjects = z.infer<typeof storeSchema>;

export const projectMemoryDirectory = (
  stateDirectory: string,
  projectId: ProjectId,
): string =>
  join(stateDirectory, "projects", projectIdSchema.parse(projectId), "memory");

async function acquireProjectsLock(
  lockPath: string,
): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    try {
      return await fileLock(lockPath);
    } catch (error) {
      if (!(error instanceof ForgeError && error.code === "busy")) throw error;
    }
    await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 10));
  }
  throw new ForgeError("busy", "Projects store is currently locked.", true);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

export async function openProjectStore(
  directory: string,
  options: Readonly<{
    protectedRoots?: readonly string[];
    now?: () => string;
  }> = {},
): Promise<ProjectStore> {
  const root = await privateDirectory(directory);
  const folder = await privateDirectory(join(root, "projects"));
  const storePath = join(folder, "projects.json");
  const lockPath = join(folder, "projects.lock");
  const now = options.now ?? (() => new Date().toISOString());
  const isProtected = await createProtectedRootMatcher([
    root,
    ...(options.protectedRoots ?? []),
  ]);

  const locked = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = await acquireProjectsLock(lockPath);
    try {
      return await operation();
    } finally {
      await release();
    }
  };

  const read = async (): Promise<StoredProjects> => {
    try {
      const parsed = storeSchema.safeParse(
        await readJson(storePath, STORE_LIMIT),
      );
      if (!parsed.success) throw storageError();
      return parsed.data;
    } catch (error) {
      if (error instanceof ForgeError && error.code === "not_found")
        return storeSchema.parse({
          version: 1,
          nextRevision: 0,
          projects: [],
        });
      throw error;
    }
  };

  const validateFolder = async (
    rawPath: string,
    label: string,
  ): Promise<string> => {
    if (isSensitivePath(rawPath))
      throw new ForgeError(
        "invalid_input",
        `${label} cannot reference a sensitive path.`,
      );
    const resolved = resolve(rawPath);
    if (isProtected(resolved))
      throw new ForgeError(
        "invalid_input",
        `${label} cannot reference a protected state directory.`,
      );
    let canonical: string;
    try {
      canonical = await realpath(resolved);
      if (!(await stat(canonical)).isDirectory())
        throw new ForgeError(
          "invalid_input",
          `${label} must be an existing directory.`,
        );
    } catch (error) {
      if (error instanceof ForgeError) throw error;
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR")
        throw new ForgeError(
          "invalid_input",
          `${label} must be an existing directory.`,
        );
      if (code === "EACCES" || code === "EPERM")
        throw new ForgeError(
          "invalid_input",
          `${label} is not accessible: permission denied.`,
        );
      throw new ForgeError(
        "invalid_input",
        `${label} could not be inspected${code ? ` (${code})` : ""}.`,
      );
    }
    if (isProtected(canonical))
      throw new ForgeError(
        "invalid_input",
        `${label} cannot reference a protected state directory.`,
      );
    if (isSensitivePath(canonical))
      throw new ForgeError(
        "invalid_input",
        `${label} cannot reference a sensitive path.`,
      );
    return canonical;
  };

  return {
    async list(): Promise<readonly Project[]> {
      const state = await read();
      return [...state.projects].sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
      );
    },
    async find(rawId: ProjectId): Promise<Project | undefined> {
      const id = projectIdSchema.parse(rawId);
      return (await read()).projects.find((project) => project.id === id);
    },
    async get(rawId: ProjectId): Promise<Project> {
      const id = projectIdSchema.parse(rawId);
      const project = (await read()).projects.find((item) => item.id === id);
      if (!project)
        throw new ForgeError("not_found", `Project "${id}" was not found.`);
      return project;
    },
    async save(rawInput): Promise<Project> {
      const input = saveProjectInputSchema.parse(rawInput);
      const primaryWorkspace = await validateFolder(
        input.project.primaryWorkspace,
        "Primary workspace",
      );
      const additionalFolders: string[] = [];
      const seen = new Set<string>([primaryWorkspace]);
      for (const candidate of input.project.additionalFolders) {
        const canonical = await validateFolder(candidate, "Additional folder");
        if (canonical === primaryWorkspace)
          throw new ForgeError(
            "invalid_input",
            "Additional folders cannot duplicate the primary workspace.",
          );
        if (seen.has(canonical))
          throw new ForgeError(
            "invalid_input",
            "Additional folders must be unique.",
          );
        seen.add(canonical);
        additionalFolders.push(canonical);
      }
      return locked(async () => {
        const state = await read();
        const projects = [...state.projects];
        const index = projects.findIndex(
          (item) => item.id === input.project.id,
        );
        const existing = index === -1 ? undefined : projects[index];
        if (
          input.expectedRevision !== undefined &&
          (existing?.revision ?? 0) !== input.expectedRevision
        )
          throw new ForgeError(
            "invalid_input",
            "Project was modified concurrently. Reload before saving.",
          );
        if (existing === undefined && projects.length >= MAX_PROJECTS)
          throw new ForgeError(
            "invalid_input",
            `At most ${MAX_PROJECTS} projects are supported.`,
          );
        const timestamp = now();
        const revision =
          Math.max(
            state.nextRevision,
            ...projects.map((project) => project.revision),
          ) + 1;
        const saved: Project = Object.freeze({
          id: input.project.id,
          name: input.project.name,
          ...(input.project.description === undefined
            ? {}
            : { description: input.project.description }),
          primaryWorkspace,
          additionalFolders: Object.freeze(additionalFolders),
          revision,
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
        });
        if (existing === undefined) projects.push(saved);
        else projects[index] = saved;
        await atomicJson(
          storePath,
          storeSchema.parse({
            version: 1,
            nextRevision: revision,
            projects,
          }),
          STORE_LIMIT,
        );
        return saved;
      });
    },
    async remove(rawInput): Promise<Project> {
      const input = removeProjectInputSchema.parse(rawInput);
      return locked(async () => {
        const state = await read();
        const projects = [...state.projects];
        const index = projects.findIndex((item) => item.id === input.projectId);
        const existing = index === -1 ? undefined : projects[index];
        if (!existing)
          throw new ForgeError(
            "not_found",
            `Project "${input.projectId}" was not found.`,
          );
        if (
          input.expectedRevision !== undefined &&
          existing.revision !== input.expectedRevision
        )
          throw new ForgeError(
            "invalid_input",
            "Project was modified concurrently. Reload before removing.",
          );
        projects.splice(index, 1);
        const nextRevision =
          Math.max(
            state.nextRevision,
            ...state.projects.map((project) => project.revision),
          ) + 1;
        await atomicJson(
          storePath,
          storeSchema.parse({
            version: 1,
            nextRevision,
            projects,
          }),
          STORE_LIMIT,
        );
        return existing;
      });
    },
  };
}
