import { z } from "zod";
import { C0_CONTROL } from "./control-characters";
import { timestampSchema } from "./schemas/base";
import { isAbsoluteWorkspacePath } from "./workspaces";

export const MAX_PROJECTS = 128;
export const MAX_PROJECT_ADDITIONAL_FOLDERS = 32;

export const projectIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export type ProjectId = z.infer<typeof projectIdSchema>;

export const projectFolderPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (value) => isAbsoluteWorkspacePath(value) && !C0_CONTROL.test(value),
    "Expected an absolute folder path without control characters.",
  );

export const projectInputSchema = z
  .object({
    id: projectIdSchema,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1024).optional(),
    primaryWorkspace: projectFolderPathSchema,
    additionalFolders: z
      .array(projectFolderPathSchema)
      .max(MAX_PROJECT_ADDITIONAL_FOLDERS)
      .default([])
      .readonly(),
  })
  .strict()
  .readonly();
export type ProjectInput = z.infer<typeof projectInputSchema>;

export const projectSchema = projectInputSchema
  .unwrap()
  .extend({
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()
  .readonly();
export type Project = z.infer<typeof projectSchema>;

export const projectsSchema = z
  .array(projectSchema)
  .max(MAX_PROJECTS)
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    "Project IDs must be unique.",
  )
  .readonly();

export const saveProjectInputSchema = z
  .object({
    project: projectInputSchema,
    expectedRevision: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
  })
  .strict()
  .readonly();
export type SaveProjectInput = z.infer<typeof saveProjectInputSchema>;

export const removeProjectInputSchema = z
  .object({
    projectId: projectIdSchema,
    expectedRevision: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    deleteMemory: z.boolean().optional(),
  })
  .strict()
  .readonly();
export type RemoveProjectInput = z.infer<typeof removeProjectInputSchema>;

export interface ProjectStore {
  list(): Promise<readonly Project[]>;
  get(id: ProjectId): Promise<Project>;
  find(id: ProjectId): Promise<Project | undefined>;
  save(input: SaveProjectInput): Promise<Project>;
  remove(input: RemoveProjectInput): Promise<Project>;
}
