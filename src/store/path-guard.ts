import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { containsPath, createProtectedRootMatcher } from "./protected-roots";

export type WorkspacePathErrorCode =
  | "PROTECTED_PATH"
  | "OUTSIDE_WORKSPACE"
  | "SYMLINK"
  | "NOT_DIRECTORY"
  | "MISSING"
  | "INVALID_PATH";

export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;
  readonly relativePath: string | null;

  constructor(code: WorkspacePathErrorCode, relativePath: string | null) {
    super(`Workspace path rejected: ${code}`);
    this.name = "WorkspacePathError";
    this.code = code;
    this.relativePath = relativePath;
  }
}

export interface WorkspacePathGuard {
  readonly root: string;
  readonly additionalRoots: readonly string[];
  readonly rootFor: (absolutePath: string) => string | undefined;
  readonly isProtected: (path: string) => boolean;
  readonly resolveRead: (relative: string) => Promise<string>;
  readonly resolveWrite: (relative: string) => Promise<string>;
}

type AccessMode = "read" | "write";

function filesystemErrorCode(error: unknown): WorkspacePathErrorCode {
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "ENOENT") return "MISSING";
    if (error.code === "ENOTDIR") return "NOT_DIRECTORY";
  }
  return "INVALID_PATH";
}

function parseRelative(relative: string): readonly string[] {
  if (relative.length === 0 || relative.includes("\0")) {
    throw new WorkspacePathError("INVALID_PATH", null);
  }
  if (isAbsolute(relative)) {
    throw new WorkspacePathError("OUTSIDE_WORKSPACE", null);
  }
  const components = relative
    .split("/")
    .filter((component) => component !== "" && component !== ".");
  let depth = 0;
  for (const component of components) {
    if (component === "..") {
      depth -= 1;
      if (depth < 0) {
        throw new WorkspacePathError("OUTSIDE_WORKSPACE", null);
      }
    } else {
      depth += 1;
    }
  }
  return components;
}

async function inspect(path: string, relativePath: string) {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    throw new WorkspacePathError(filesystemErrorCode(error), relativePath);
  }
}

function stripTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export async function createWorkspacePathGuard(
  workspace: string,
  protectedRoots: readonly string[] = [],
  additionalRoots: readonly string[] = [],
): Promise<WorkspacePathGuard> {
  if (workspace.length === 0 || workspace.includes("\0")) {
    throw new WorkspacePathError("INVALID_PATH", null);
  }
  let root: string;
  try {
    root = await realpath(workspace);
  } catch (error: unknown) {
    throw new WorkspacePathError(filesystemErrorCode(error), null);
  }
  const isProtected = await createProtectedRootMatcher(protectedRoots);
  const rootInfo = await inspect(root, ".");
  if (!rootInfo.isDirectory()) {
    throw new WorkspacePathError("NOT_DIRECTORY", ".");
  }

  const resolvedAdditional: string[] = [];
  const rootAliases = new Map<string, string>();
  const registerRoot = (declared: string, canonical: string): void => {
    rootAliases.set(stripTrailingSlashes(canonical), canonical);
    const normalizedDeclared = stripTrailingSlashes(resolve(declared));
    if (!rootAliases.has(normalizedDeclared)) {
      rootAliases.set(normalizedDeclared, canonical);
    }
  };
  registerRoot(workspace, root);

  const seenAdditional = new Set<string>([root]);
  for (const candidate of additionalRoots) {
    if (candidate.length === 0 || candidate.includes("\0")) {
      throw new WorkspacePathError("INVALID_PATH", null);
    }
    let canonical: string;
    try {
      canonical = await realpath(candidate);
    } catch (error: unknown) {
      throw new WorkspacePathError(filesystemErrorCode(error), null);
    }
    if (isProtected(canonical) || isProtected(resolve(candidate))) {
      throw new WorkspacePathError("PROTECTED_PATH", null);
    }
    const info = await inspect(canonical, ".");
    if (!info.isDirectory()) {
      throw new WorkspacePathError("NOT_DIRECTORY", ".");
    }
    if (!seenAdditional.has(canonical)) {
      seenAdditional.add(canonical);
      resolvedAdditional.push(canonical);
    }
    registerRoot(candidate, canonical);
  }

  const canonicalRoots = Object.freeze([root, ...resolvedAdditional]);
  const sortedCanonicalRoots = [...canonicalRoots].sort(
    (a, b) => b.length - a.length,
  );
  const sortedAliases = [...rootAliases.entries()].sort(
    (a, b) => b[0].length - a[0].length,
  );

  function rootFor(absolutePath: string): string | undefined {
    const normalized = resolve(absolutePath);
    for (const candidate of sortedCanonicalRoots) {
      if (containsPath(candidate, normalized)) return candidate;
    }
    return undefined;
  }

  function matchAbsolute(
    inputPath: string,
  ): Readonly<{ baseRoot: string; relativePath: string }> {
    // Preserve strict single-workspace semantics unless additional project
    // folders are explicitly attached to this guard.
    if (resolvedAdditional.length === 0) {
      throw new WorkspacePathError("OUTSIDE_WORKSPACE", null);
    }
    const trimmed = stripTrailingSlashes(inputPath);
    for (const [prefix, canonical] of sortedAliases) {
      if (trimmed === prefix) {
        return { baseRoot: canonical, relativePath: "." };
      }
      if (prefix === "/") {
        return { baseRoot: canonical, relativePath: trimmed.slice(1) || "." };
      }
      if (trimmed.startsWith(`${prefix}/`)) {
        return {
          baseRoot: canonical,
          relativePath: trimmed.slice(prefix.length + 1),
        };
      }
    }
    throw new WorkspacePathError("OUTSIDE_WORKSPACE", null);
  }

  async function resolveWithin(
    baseRoot: string,
    relative: string,
    mode: AccessMode,
  ): Promise<string> {
    const components = parseRelative(relative);
    const normalized: string[] = [];
    for (const component of components) {
      if (component === "..") {
        normalized.pop();
      } else {
        normalized.push(component);
      }
    }
    const safeRelative = normalized.length === 0 ? "." : normalized.join("/");
    let current = baseRoot;
    // Do not normalize away components before inspecting them: a/../b must
    // still reject a symlink (or missing/non-directory entry) at a.
    const steps = components.length === 0 ? ["."] : components;
    for (const [index, component] of steps.entries()) {
      current = resolve(current, component);
      if (isProtected(current))
        throw new WorkspacePathError("PROTECTED_PATH", safeRelative);
      const final = index === steps.length - 1;
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await inspect(current, safeRelative);
      } catch (error: unknown) {
        if (
          error instanceof WorkspacePathError &&
          error.code === "MISSING" &&
          mode === "write" &&
          final &&
          component !== ".." &&
          component !== "."
        ) {
          return join(baseRoot, safeRelative);
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new WorkspacePathError("SYMLINK", safeRelative);
      }
      if (!final) {
        if (!info.isDirectory()) {
          throw new WorkspacePathError("NOT_DIRECTORY", safeRelative);
        }
        continue;
      }
      if (mode === "write" && info.isDirectory()) {
        throw new WorkspacePathError("NOT_DIRECTORY", safeRelative);
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new WorkspacePathError("INVALID_PATH", safeRelative);
      }
    }
    return current;
  }

  async function resolveTarget(
    inputPath: string,
    mode: AccessMode,
  ): Promise<string> {
    if (inputPath.length === 0 || inputPath.includes("\0")) {
      throw new WorkspacePathError("INVALID_PATH", null);
    }
    if (isAbsolute(inputPath)) {
      const matched = matchAbsolute(inputPath);
      return resolveWithin(matched.baseRoot, matched.relativePath, mode);
    }
    return resolveWithin(root, inputPath, mode);
  }

  return Object.freeze({
    root,
    additionalRoots: Object.freeze(resolvedAdditional),
    rootFor,
    isProtected,
    resolveRead: (path: string) => resolveTarget(path, "read"),
    resolveWrite: (path: string) => resolveTarget(path, "write"),
  });
}
