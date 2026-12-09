// What the runtime keeps per task while it runs: its conversation, current turn, queued messages and
// pending approvals. Only the runtime and its helpers use these; the browser sees WorkspaceAgent.
import { randomUUID } from "node:crypto";
import { safeError, type Id, type Turn } from "./app-server.ts";
import type { RefState } from "./workspace-git-activity.ts";
import type { SavedSession } from "./workspace-store.ts";
import type { PermissionApproval, SystemMessageKind, WorkspaceAgent, WorkspaceMessage } from "./workspace-types.ts";

export type Run = {
  turn?: Turn;
  message: WorkspaceMessage;
  /** Pending approvals; `resolving` is set while an allowed repository is being read before the reply. */
  commandApprovals?: Map<Id, { message: WorkspaceMessage; responses: ApprovalResponses; resolving?: boolean }>;
  fileChanges?: Map<string, string[]>;
  interrupting?: boolean;
  /** Background subagents the provider is still running after the agent ended its response. */
  awaitingSubagents?: number;
  /** Background commands the provider is still running after the agent ended its response. */
  awaitingCommands?: number;
  demoTimer?: ReturnType<typeof setTimeout>;
};
export type ApprovalResponses = { approve?: object; approveForSession?: object & Record<string, unknown>; decline: object };
export type ApprovalOffer = { view: Omit<PermissionApproval, "status">; responses: ApprovalResponses };
export type AgentSession = {
  agent: WorkspaceAgent;
  threadId?: string;
  freshThread?: boolean;
  toolVersion?: number;
  run?: Run;
  recovery?: SavedSession["run"];
  opening?: boolean;
  /** An edited message is rewinding the provider's thread; nothing else may start a turn meanwhile. */
  rewinding?: boolean;
  queue: WorkspaceMessage[];
  stream: Map<string, WorkspaceMessage>;
  /** What Orchestra last read from the task's repositories during the current turn. */
  gitWatch?: GitWatch;
  /** The task's Git readings, run one after another, including a finished turn's last one. */
  gitChain?: Promise<void>;
  /** Repository instruction files already in each agent's context, by agent ("" for the task's own conversation). */
  instructionsSent?: Map<string, Set<string>>;
  /** Paths the task's Codex turn worked in, whose repositories' instructions go to the next turn. */
  touchedPaths?: string[];
};
export type GitWatch = {
  /** Branch tips per repository, to report commits and pushes made since. */
  refs: Map<string, RefState>;
  /** Linked worktree paths per repository, to notice the ones the task creates. */
  worktrees: Map<string, Set<string>>;
  timer?: ReturnType<typeof setTimeout>;
};

export function message(role: WorkspaceMessage["role"], text: string, kind?: SystemMessageKind, createdAt: number | null = Date.now()): WorkspaceMessage {
  return { id: randomUUID(), role, text, ...(createdAt === null ? {} : { createdAt }), ...(kind ? { kind } : {}) };
}

export function errorText(error: unknown) {
  return safeError(error instanceof Error ? error.message : error);
}

/**
 * Recognizes rate and usage limits. Codex reports an HTTP 429 from a provider as
 * "exceeded retry limit, last status: 429 Too Many Requests" with structured codexErrorInfo.
 */
export function limitDetail(engineName: string, detail: string, error: unknown) {
  const info = (error as { codexErrorInfo?: unknown } | undefined)?.codexErrorInfo;
  const structured = info === "usageLimitExceeded" || (!!info && typeof info === "object" &&
    Object.entries(info).some(([kind, value]) => kind === "usageLimitExceeded" ||
      (value as { httpStatusCode?: unknown } | null)?.httpStatusCode === 429));
  const phrase = /\b(usage|rate) limit\b|too many requests|insufficient_quota|exceeded your current quota|last status: 429\b/i;
  if (!structured && !phrase.test(detail)) return undefined;
  if (/\b(usage|rate) limit\b/i.test(detail)) return detail;
  return `${engineName} hit a rate or usage limit. ${detail}`;
}

export const input = (text: string) => [{ type: "text", text, text_elements: [] }];
export const hasSubmittedMessage = (agent: WorkspaceAgent) =>
  agent.messages.some((entry) => entry.role === "user" && entry.state !== "queued");
export const shorten = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
