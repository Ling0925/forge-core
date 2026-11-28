import { z } from "zod";
import { projectIdSchema } from "./projects";
import { sessionIdSchema, timestampSchema } from "./schemas/base";

export const dispatcherNoticeKindSchema = z.enum([
  "dispatched",
  "approval_requested",
  "approval_resolved",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type DispatcherNoticeKind = z.infer<typeof dispatcherNoticeKindSchema>;

export const dispatcherApprovalInfoSchema = z
  .object({
    id: z.string().uuid(),
    toolName: z.string().min(1).max(128),
    summary: z.string().max(1024),
    command: z.string().max(2048).optional(),
  })
  .strict()
  .readonly();
export type DispatcherApprovalInfo = z.infer<
  typeof dispatcherApprovalInfoSchema
>;

export const dispatcherNoticePayloadSchema = z
  .object({
    noticeId: z.string().uuid(),
    childSessionId: sessionIdSchema,
    runId: z.string().uuid().optional(),
    kind: dispatcherNoticeKindSchema,
    title: z.string().min(1).max(256),
    projectId: projectIdSchema.optional(),
    workspace: z.string().min(1).max(4096),
    status: z.enum([
      "idle",
      "running",
      "awaiting_approval",
      "completed",
      "cancelled",
      "failed",
      "interrupted",
    ]),
    action: z.enum(["created", "continued", "steered", "queued"]).optional(),
    summary: z.string().max(4096).optional(),
    changesCount: z.number().int().nonnegative().optional(),
    approval: dispatcherApprovalInfoSchema.optional(),
    approvalId: z.string().uuid().optional(),
    approved: z.boolean().optional(),
    messageIndex: z.number().int().nonnegative().optional(),
  })
  .strict()
  .readonly();
export type DispatcherNoticePayload = z.infer<
  typeof dispatcherNoticePayloadSchema
>;

export const dispatcherEventSchema = z
  .object({
    type: z.literal("dispatcher_update"),
    dispatcherSessionId: sessionIdSchema,
    timestamp: timestampSchema,
    notice: dispatcherNoticePayloadSchema,
  })
  .strict()
  .readonly();
export type DispatcherEvent = z.infer<typeof dispatcherEventSchema>;
