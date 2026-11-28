import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { TextDecoder } from "node:util";
import {
  ForgeError,
  type WorkspaceDirectoryListingDto,
  type WorkspaceFileEntryDto,
  type WorkspaceFilePreviewDto,
  containsSensitiveText,
  isSensitivePath,
} from "../shared";

import { createWorkspacePathGuard } from "../store";

const MAX_DIRECTORY_ENTRIES = 500;
const MAX_PREVIEW_BYTES = 64 * 1024;

const IGNORED_DIRECTORY_NAMES = new Set([".git", ".build", ".cache", ".vite"]);

export interface WorkspaceFileOptions {
  readonly protectedRoots?: readonly string[];
  readonly additionalRoots?: readonly string[];
  readonly redactValues?: readonly string[];
}

function normalizeSecrets(values: readonly string[] = []): readonly string[] {
  return [...values]
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length);
}

function redactPreview(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets) {
    clean = clean.split(secret).join("[REDACTED]");
  }
  if (containsSensitiveText(clean)) {
    return "[敏感内容已隐藏]";
  }
  return clean;
}

export async function listWorkspaceDirectory(
  workspace: string,
  relativePath = ".",
  options: WorkspaceFileOptions = {},
): Promise<WorkspaceDirectoryListingDto> {
  const normalizedInput =
    relativePath.trim() === "" ? "." : relativePath.trim();
  if (isSensitivePath(normalizedInput)) {
    throw new ForgeError("tool", "不允许访问敏感路径。");
  }
  const secrets = normalizeSecrets(options.redactValues);
  const guard = await createWorkspacePathGuard(
    workspace,
    options.protectedRoots,
    options.additionalRoots,
  );
  const target = await guard.resolveRead(normalizedInput);
  const matchedRoot = guard.rootFor(target) ?? guard.root;
  const isPrimary = matchedRoot === guard.root;
  const localRelative = relative(matchedRoot, target) || ".";
  if (
    isSensitivePath(localRelative) ||
    secrets.some((secret) => target.includes(secret))
  ) {
    throw new ForgeError("tool", "不允许访问敏感路径。");
  }
  const safeRelative = isPrimary ? localRelative : target;
  const targetInfo = await lstat(target);
  if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) {
    throw new ForgeError("tool", "目标路径不是有效目录。");
  }

  const collected: WorkspaceFileEntryDto[] = [];
  let truncated = false;
  const dir = await opendir(target);
  for await (const item of dir) {
    if (
      item.isSymbolicLink() ||
      IGNORED_DIRECTORY_NAMES.has(item.name) ||
      isSensitivePath(item.name) ||
      secrets.some((secret) => item.name.includes(secret))
    ) {
      continue;
    }
    const childPath = join(target, item.name);
    if (guard.isProtected(childPath)) {
      continue;
    }
    let childInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      childInfo = await lstat(childPath);
    } catch {
      continue;
    }
    if (childInfo.isSymbolicLink()) {
      continue;
    }
    if (!childInfo.isDirectory() && !childInfo.isFile()) {
      continue;
    }
    const childRelative = isPrimary
      ? relative(guard.root, childPath) || item.name
      : childPath;
    collected.push({
      name: item.name,
      path: childRelative,
      kind: childInfo.isDirectory() ? "directory" : "file",
      ...(childInfo.isFile() ? { sizeBytes: childInfo.size } : {}),
      updatedAt: new Date(childInfo.mtimeMs).toISOString(),
    });
  }

  collected.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
    return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
  });

  if (collected.length > MAX_DIRECTORY_ENTRIES) {
    truncated = true;
  }
  const entries = collected.slice(0, MAX_DIRECTORY_ENTRIES);
  const rawParent =
    localRelative === "."
      ? null
      : isPrimary
        ? dirname(localRelative)
        : dirname(target);
  const parentPath = rawParent === "" ? "." : rawParent;

  return {
    workspace: matchedRoot,
    path: safeRelative,
    parentPath,
    entries,
    truncated,
  };
}

export async function readWorkspaceFilePreview(
  workspace: string,
  relativePath: string,
  options: WorkspaceFileOptions = {},
): Promise<WorkspaceFilePreviewDto> {
  const normalizedInput = relativePath.trim();
  if (normalizedInput.length === 0 || isSensitivePath(normalizedInput)) {
    throw new ForgeError("tool", "不允许读取敏感或无效文件路径。");
  }
  const secrets = normalizeSecrets(options.redactValues);
  const guard = await createWorkspacePathGuard(
    workspace,
    options.protectedRoots,
    options.additionalRoots,
  );
  const target = await guard.resolveRead(normalizedInput);
  const matchedRoot = guard.rootFor(target) ?? guard.root;
  const isPrimary = matchedRoot === guard.root;
  const localRelative = relative(matchedRoot, target) || ".";
  if (
    localRelative === "." ||
    isSensitivePath(localRelative) ||
    secrets.some((secret) => target.includes(secret))
  ) {
    throw new ForgeError("tool", "不允许读取敏感文件路径。");
  }
  const safeRelative = isPrimary ? localRelative : target;
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new ForgeError("tool", "目标路径不是普通文件。");
  }

  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      throw new ForgeError("tool", "目标路径不是普通文件。");
    }
    const toRead = Math.min(opened.size, MAX_PREVIEW_BYTES);
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const chunk = await handle.read(buffer, offset, toRead - offset, offset);
      if (chunk.bytesRead === 0) break;
      offset += chunk.bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    if (slice.includes(0)) {
      return {
        path: safeRelative,
        sizeBytes: opened.size,
        content: "",
        truncated: false,
        binary: true,
      };
    }
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(slice);
    } catch {
      return {
        path: safeRelative,
        sizeBytes: opened.size,
        content: "",
        truncated: false,
        binary: true,
      };
    }
    return {
      path: safeRelative,
      sizeBytes: opened.size,
      content: redactPreview(decoded, secrets),
      truncated: opened.size > offset,
      binary: false,
    };
  } finally {
    await handle.close();
  }
}
