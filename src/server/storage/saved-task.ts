import { isAbsolute } from "node:path";
import type { WorkspaceAgent, WorkspaceMessage } from "../../shared/types.ts";

/**
 * Brings a task saved by an earlier Orchestra up to date. Tasks used to start read-only and write only in
 * approved implementation turns with pinned delivery; their worktrees and checkout edits stay reviewable as
 * the task's own locations, and an approval request left pending becomes a plain notice.
 */
export function upgradeSavedTask(agent: WorkspaceAgent) {
  const legacy = agent as WorkspaceAgent & Record<string, any>;
  const worktrees = [...(agent.taskWorktrees ?? [])];
  const addWorktree = (entry: any, projectId = entry?.projectId) => {
    if (!entry || typeof entry.path !== "string" || typeof entry.base !== "string" || typeof projectId !== "string" ||
        worktrees.some(({ path }) => path === entry.path)) return;
    worktrees.push({ projectId, path: entry.path, base: entry.base, ...(typeof entry.branch === "string" ? { branch: entry.branch } : {}) });
  };
  if (Array.isArray(legacy.directCandidates)) for (const entry of legacy.directCandidates) addWorktree(entry);
  else if (legacy.candidate) addWorktree(legacy.candidate, agent.projectId);
  if (Array.isArray(legacy.scopedWorktrees)) for (const entry of legacy.scopedWorktrees) addWorktree(entry);
  if (worktrees.length) agent.taskWorktrees = worktrees;
  if (Array.isArray(legacy.checkoutEdits) && !agent.checkoutBases) agent.checkoutBases = legacy.checkoutEdits;
  for (const key of ["candidate", "directCandidates", "scopedWorktrees", "checkoutEdits", "integration"]) delete legacy[key];
  if (agent.directTask) {
    const { projectIds, folder } = agent.directTask;
    agent.directTask = { projectIds, ...(typeof folder === "string" && isAbsolute(folder) ? { folder } : {}) };
  }
  for (const entry of agent.messages) {
    const old = entry as WorkspaceMessage & { implementationRequest?: { status?: string } };
    if (!old.implementationRequest) continue;
    if (old.implementationRequest.status === "pending") entry.kind = "notice";
    delete old.implementationRequest;
  }
  if ((agent.status as string) === "awaiting-confirmation") agent.status = "done";
}
