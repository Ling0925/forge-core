import { z } from "zod";
import {
  type LocalToolRegistry,
  agentProfileIdSchema,
  defineTool,
  invalidToolInput,
  permissionSchema,
  projectIdSchema,
  recoverToolInputError,
  sessionIdSchema,
  sessionStatusSchema,
  sessionTitleSchema,
  settingsFields,
} from "../shared";

const listProjectsInputSchema = z.object({}).strict();

const listSessionsInputSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    status: sessionStatusSchema.optional(),
    includeArchived: z.boolean().optional(),
    dispatchedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const readSessionInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    recentMessages: z.number().int().min(1).max(40).optional(),
  })
  .strict();

const dispatchInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(200000),
    sessionId: sessionIdSchema.optional(),
    projectId: projectIdSchema.optional(),
    workspace: z.string().trim().min(1).max(4096).optional(),
    title: sessionTitleSchema.optional(),
    profileId: agentProfileIdSchema.optional(),
    isolation: z.enum(["shared", "worktree"]).optional(),
    mode: z.enum(["build", "plan"]).optional(),
    permission: permissionSchema.optional(),
    model: settingsFields.model.optional(),
  })
  .strict();

const cancelSessionInputSchema = z
  .object({
    sessionId: sessionIdSchema,
  })
  .strict();

const answerApprovalInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    approvalId: z.string().uuid().optional(),
    approved: z.boolean(),
  })
  .strict();

const archiveSessionInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    archived: z.boolean(),
  })
  .strict();

export type BotListSessionsInput = z.infer<typeof listSessionsInputSchema>;
export type BotReadSessionInput = z.infer<typeof readSessionInputSchema>;
export type BotDispatchInput = z.infer<typeof dispatchInputSchema>;
export type BotCancelSessionInput = z.infer<typeof cancelSessionInputSchema>;
export type BotAnswerApprovalInput = z.infer<typeof answerApprovalInputSchema>;
export type BotArchiveSessionInput = z.infer<typeof archiveSessionInputSchema>;

export interface DispatcherToolActions {
  listProjects(): Promise<unknown>;
  listSessions(input: BotListSessionsInput): Promise<unknown>;
  readSession(input: BotReadSessionInput): Promise<unknown>;
  dispatch(input: BotDispatchInput): Promise<unknown>;
  cancelSession(input: BotCancelSessionInput): Promise<unknown>;
  answerApproval(input: BotAnswerApprovalInput): Promise<unknown>;
  archiveSession(input: BotArchiveSessionInput): Promise<unknown>;
}

const READ_ONLY_TOOLS = new Set([
  "bot_list_projects",
  "bot_list_sessions",
  "bot_read_session",
]);

export function createDispatcherTools(
  actions: DispatcherToolActions,
): LocalToolRegistry {
  const tool = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    execute: (input: T) => Promise<unknown>,
  ) => ({
    definition: defineTool(name, description, schema),
    execute: (input: unknown) => execute(schema.parse(input)),
  });

  const entries = [
    tool(
      "bot_list_projects",
      "List all configured Projects (id, name, description, primaryWorkspace, additionalFolders) to route tasks to the right project and isolated memory.",
      listProjectsInputSchema,
      () => actions.listProjects(),
    ),
    tool(
      "bot_list_sessions",
      "List Forge sessions with live running state, pending approval counts, project assignment, and titles.",
      listSessionsInputSchema,
      actions.listSessions,
    ),
    tool(
      "bot_read_session",
      "Inspect a target session's status, recent messages, pending approvals, plan progress, and changed files.",
      readSessionInputSchema,
      actions.readSession,
    ),
    tool(
      "bot_dispatch",
      "Asynchronously dispatch a task to a new session (optionally bound to a projectId, workspace, or profileId) or continue/steer an existing sessionId. Returns immediately without waiting for completion.",
      dispatchInputSchema,
      actions.dispatch,
    ),
    tool(
      "bot_cancel_session",
      "Cancel the active run on a managed session.",
      cancelSessionInputSchema,
      actions.cancelSession,
    ),
    tool(
      "bot_answer_approval",
      "Approve or reject a pending tool/command approval on a managed session (defaults to the first pending approval if approvalId is omitted).",
      answerApprovalInputSchema,
      actions.answerApproval,
    ),
    tool(
      "bot_archive_session",
      "Archive or unarchive a managed session.",
      archiveSessionInputSchema,
      actions.archiveSession,
    ),
  ];

  return {
    definitions: entries.map((entry) => entry.definition),
    isConcurrencySafe: (call) => READ_ONLY_TOOLS.has(call.function.name),
    async execute(call) {
      const entry = entries.find(
        (candidate) =>
          candidate.definition.function.name === call.function.name,
      );
      if (!entry) return invalidToolInput("Unknown dispatcher tool.");
      try {
        const raw = call.function.arguments.trim();
        const parsed = raw ? JSON.parse(raw) : {};
        return {
          content: JSON.stringify(await entry.execute(parsed)),
          isError: false,
        };
      } catch (error) {
        const result = recoverToolInputError(error);
        if (result) return result;
        throw error;
      }
    },
    async dispose() {},
  };
}
