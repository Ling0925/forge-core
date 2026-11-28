import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  type AgentWorktreeService,
  type CreateProfileSessionInput,
  type CreateSessionInput,
  ForgeError,
  type Project,
  type ProjectId,
  type PublicSettings,
  type SessionId,
  type SessionSnapshot,
  type SessionStore,
  createProfileSessionInputSchema,
  narrowestPermission,
  sessionOriginWorkspace,
  settingsFields,
} from "../shared";

import type { openSessionStore } from "../store";
import { resolveAgentProfile } from "./agent-profiles";
import { createAgentSession } from "./agent-sessions";
import { assertBoundary } from "./context";
import { fallbackSourceId, inferSourceId } from "./harness-provider-selection";

export async function createSessionWithProfile(
  deps: {
    store: SessionStore;
    settings: PublicSettings;
    agentWorktrees: AgentWorktreeService;
    getProject?: (id: ProjectId) => Promise<Project>;
  },
  raw: CreateProfileSessionInput,
  signal: AbortSignal,
): Promise<SessionSnapshot> {
  const input = createProfileSessionInputSchema.parse(raw);
  const profile = resolveAgentProfile(
    deps.settings.agentProfiles ?? [],
    input.profileId,
  );
  const selection = await resolveNewSession(
    deps.settings,
    {
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(profile.model.mode === "fixed"
        ? {
            model: profile.model.model,
            providerSourceId: profile.model.providerSourceId,
          }
        : {}),
    },
    deps.getProject,
  );
  return createAgentSession(
    deps,
    {
      workspace: selection.workspace,
      ...(selection.projectId ? { projectId: selection.projectId } : {}),
      title: input.title ?? "New session",
      titleSource: input.title === undefined ? "default" : "user",
      model: settingsFields.model.parse(selection.model),
      ...(selection.providerSourceId
        ? { providerSourceId: selection.providerSourceId }
        : {}),
      ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
      ...(input.dispatchedBySessionId
        ? { dispatchedBySessionId: input.dispatchedBySessionId }
        : {}),
      profile,
      permission: narrowestPermission(
        deps.settings.defaultPermission,
        profile.permission,
      ),
      isolation: input.isolation ?? profile.isolation,
    },
    signal,
  );
}

/**
 * Copy a session's history up to a native-call boundary into a new session.
 * The caller holds the source session's lock.
 */
export const forkSessionSnapshot = async (
  store: Awaited<ReturnType<typeof openSessionStore>>,
  id: SessionId,
  boundary: number | undefined,
): Promise<SessionSnapshot> => {
  const source = await store.get(id);
  const end = boundary ?? source.messages.length;
  assertBoundary(source.messages, end);
  let contextSummary: SessionSnapshot["contextSummary"];
  if (source.contextSummary && source.contextSummary.boundary <= end) {
    try {
      assertBoundary(source.messages, source.contextSummary.boundary);
      contextSummary = source.contextSummary;
    } catch {
      // Do not propagate stale memory whose boundary splits native calls.
    }
  }
  const fork = await store.create({
    workspace: source.workspace,
    originWorkspace: sessionOriginWorkspace(source),
    ...(source.projectId ? { projectId: source.projectId } : {}),
    title: `Fork: ${source.title}`.slice(0, 256),
    model: source.model,
    ...(source.providerSourceId
      ? { providerSourceId: source.providerSourceId }
      : {}),
    ...(source.routeGroupId ? { routeGroupId: source.routeGroupId } : {}),
  });
  const next = {
    ...fork,
    messages: source.messages.slice(0, end),
    ...(contextSummary ? { contextSummary } : {}),
    plan: source.plan,
    plans: source.plans,
    permissionCeiling: source.permissionCeiling,
    parentSessionId: source.parentSessionId,
    agentTask: source.agentTask,
    ownership: source.ownership,
    writePaths: source.writePaths,
    forkedFrom: id,
  };
  await store.save(next);
  return next;
};

async function assertWorkspaceDirectory(rawWorkspace: string): Promise<string> {
  const workspace = resolve(rawWorkspace);
  if (!isAbsolute(workspace))
    throw new ForgeError(
      "invalid_input",
      "Workspace must be an absolute directory.",
    );
  let directory: boolean;
  try {
    directory = (await stat(workspace)).isDirectory();
  } catch (error) {
    // Only a missing path is "not an existing directory"; access and I/O
    // failures are reported as such so they are not mistaken for typos.
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") directory = false;
    else if (code === "EACCES" || code === "EPERM")
      throw new ForgeError(
        "invalid_input",
        "Workspace is not accessible: permission denied.",
      );
    else
      throw new ForgeError(
        "invalid_input",
        `Workspace could not be inspected${code ? ` (${code})` : ""}.`,
      );
  }
  if (!directory)
    throw new ForgeError(
      "invalid_input",
      "Workspace must be an existing directory.",
    );
  return workspace;
}

/**
 * Validate a new session's selection and workspace. Returns the unparsed
 * model; the caller parses it while creating the session.
 */
export const resolveNewSession = async (
  settings: PublicSettings,
  input: CreateSessionInput,
  getProject?: (id: ProjectId) => Promise<Project>,
) => {
  // A new session pins the source of the model the user picked, so choosing
  // a model alone is enough to switch providers.
  const group = input.routeGroupId
    ? settings.routeGroups?.find((item) => item.id === input.routeGroupId)
    : undefined;
  if (input.routeGroupId && !group)
    throw new ForgeError("not_found", "未找到所选路由组。");
  const firstMember = group?.members.find((member) => member.enabled !== false);
  const providerSourceId =
    firstMember?.sourceId ??
    input.providerSourceId ??
    inferSourceId(settings, input.model) ??
    fallbackSourceId(settings);
  const source = settings.providerSources?.find(
    (candidate) => candidate.id === providerSourceId,
  );
  if (providerSourceId && !source)
    throw new ForgeError(
      "invalid_input",
      "The session's provider source is unavailable. Select an existing source explicitly.",
    );
  const model =
    firstMember?.model ?? input.model ?? source?.model ?? settings.model;
  if (!model)
    throw new ForgeError(
      "invalid_input",
      "Select a model before creating a session.",
    );
  if (input.projectId !== undefined) {
    if (!getProject)
      throw new ForgeError(
        "invalid_input",
        "Projects are not enabled on this host.",
      );
    const project = await getProject(input.projectId);
    const primaryWorkspace = await assertWorkspaceDirectory(
      project.primaryWorkspace,
    );
    if (input.workspace !== undefined) {
      const requested = await assertWorkspaceDirectory(input.workspace);
      if ((await realpath(requested)) !== (await realpath(primaryWorkspace)))
        throw new ForgeError(
          "invalid_input",
          "Session workspace must match the project's primary workspace.",
        );
    }
    return {
      workspace: primaryWorkspace,
      projectId: project.id,
      model,
      providerSourceId,
      group,
    };
  }
  if (input.workspace === undefined)
    throw new ForgeError(
      "invalid_input",
      "Either workspace or projectId is required.",
    );
  const workspace = await assertWorkspaceDirectory(input.workspace);
  return { workspace, projectId: undefined, model, providerSourceId, group };
};
