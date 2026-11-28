import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openProjectStore } from "../../src/store/projects";

let tempRoot = "";
let stateDir = "";
let primaryDir = "";
let extraDirA = "";
let extraDirB = "";

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "forge-projects-store-"));
  stateDir = join(tempRoot, "state");
  primaryDir = join(tempRoot, "primary");
  extraDirA = join(tempRoot, "extra-a");
  extraDirB = join(tempRoot, "extra-b");
  await mkdir(primaryDir, { recursive: true });
  await mkdir(extraDirA, { recursive: true });
  await mkdir(extraDirB, { recursive: true });
});

afterEach(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

describe("project store", () => {
  it("saves, canonicalizes, updates with optimistic concurrency, lists, and removes projects", async () => {
    const store = await openProjectStore(stateDir);
    expect(await store.list()).toEqual([]);

    const aliasPrimary = join(tempRoot, "primary-link");
    await symlink(primaryDir, aliasPrimary, "dir");

    const created = await store.save({
      project: {
        id: "alpha",
        name: "Alpha Project",
        description: "Multi-folder workspace",
        primaryWorkspace: aliasPrimary,
        additionalFolders: [extraDirA],
      },
      expectedRevision: 0,
    });

    expect(created.id).toBe("alpha");
    expect(created.revision).toBe(1);
    expect(created.primaryWorkspace).toBe(await realpath(primaryDir));
    expect(created.additionalFolders).toEqual([await realpath(extraDirA)]);

    // Stale expectedRevision is rejected.
    await expect(
      store.save({
        project: {
          id: "alpha",
          name: "Stale update",
          primaryWorkspace: primaryDir,
          additionalFolders: [],
        },
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Valid update bumps revision and preserves createdAt.
    const updated = await store.save({
      project: {
        id: "alpha",
        name: "Alpha Updated",
        primaryWorkspace: primaryDir,
        additionalFolders: [extraDirA, extraDirB],
      },
      expectedRevision: 1,
    });
    expect(updated.revision).toBe(2);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.additionalFolders).toEqual([
      await realpath(extraDirA),
      await realpath(extraDirB),
    ]);
    expect((await store.get("alpha")).name).toBe("Alpha Updated");
    expect((await store.list()).map((p) => p.id)).toEqual(["alpha"]);

    // Removing with wrong expectedRevision fails.
    await expect(
      store.remove({ projectId: "alpha", expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Removing succeeds and advances nextRevision so re-creating never reuses revision 1 or 2.
    const removed = await store.remove({
      projectId: "alpha",
      expectedRevision: 2,
    });
    expect(removed.id).toBe("alpha");
    expect(await store.find("alpha")).toBeUndefined();
    await expect(store.get("alpha")).rejects.toMatchObject({
      code: "not_found",
    });

    const recreated = await store.save({
      project: {
        id: "alpha",
        name: "Alpha Recreated",
        primaryWorkspace: primaryDir,
        additionalFolders: [],
      },
      expectedRevision: 0,
    });
    expect(recreated.revision).toBeGreaterThan(2);
  });

  it("rejects duplicate, missing, non-directory, sensitive, and protected folders", async () => {
    const store = await openProjectStore(stateDir);
    const filePath = join(primaryDir, "not-a-dir.txt");
    await writeFile(filePath, "hello");
    const aliasExtraA = join(tempRoot, "extra-a-link");
    await symlink(extraDirA, aliasExtraA, "dir");
    const sensitiveDir = join(tempRoot, ".ssh");
    await mkdir(sensitiveDir, { recursive: true });

    // Missing primaryWorkspace.
    await expect(
      store.save({
        project: {
          id: "bad-missing",
          name: "Bad",
          primaryWorkspace: join(tempRoot, "absent"),
          additionalFolders: [],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // File instead of directory.
    await expect(
      store.save({
        project: {
          id: "bad-file",
          name: "Bad",
          primaryWorkspace: filePath,
          additionalFolders: [],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Additional folder duplicates primaryWorkspace.
    await expect(
      store.save({
        project: {
          id: "dup-primary",
          name: "Bad",
          primaryWorkspace: primaryDir,
          additionalFolders: [primaryDir],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Additional folders duplicate each other through a symlink alias.
    await expect(
      store.save({
        project: {
          id: "dup-extra",
          name: "Bad",
          primaryWorkspace: primaryDir,
          additionalFolders: [extraDirA, aliasExtraA],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Sensitive path refused.
    await expect(
      store.save({
        project: {
          id: "sensitive",
          name: "Bad",
          primaryWorkspace: primaryDir,
          additionalFolders: [sensitiveDir],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Protected FORGE_HOME state directory refused.
    await expect(
      store.save({
        project: {
          id: "protected",
          name: "Bad",
          primaryWorkspace: primaryDir,
          additionalFolders: [stateDir],
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
