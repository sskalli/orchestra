// What each turn tells the agent: its standing instructions, the folders it may write, and the context that comes
// with a message (repository instructions, repository access, open questions, other tasks in the same repositories).
import { isAbsolute } from "node:path";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fromOrchestrator, legacyQuestionResolutionPrefix, orchestratorInstructions, questionResolutionToolVersion } from "./workspace-agent-tools.ts";
import { toolCacheFolders } from "./workspace-permissions.ts";
import { commandPaths, instructionContext, instructionFiles } from "./workspace-repositories.ts";
import type { WorkspaceRepository } from "./workspace-repositories.ts";
import type { WorkspaceProject } from "./workspace-projects.ts";
import type { AgentSession } from "./workspace-session.ts";
import type { WorkspaceMessage, WorkspaceProvider } from "./workspace-types.ts";

/** What turn context needs from the runtime. */
export type TurnContextHost = {
  readonly engine: WorkspaceProvider;
  readonly projects: readonly WorkspaceProject[];
  repositories(): readonly WorkspaceRepository[];
  repositoryPath(id: string): string | undefined;
};

export class TurnContext {
  private readonly host: TurnContextHost;

  constructor(host: TurnContextHost) {
    this.host = host;
  }

  /** Every task reads all workspace folders. */
  workspaceFolders() {
    return this.host.projects.map(({ path }) => path);
  }

  instructions(session: AgentSession) {
    // The orchestrator mostly coordinates, so it gets the essentials of task work, not the full rules, on every turn.
    if (session.agent.orchestrator) {
      return orchestratorInstructions +
        ` You can read every workspace folder: ${JSON.stringify(this.host.projects)}. Your working folder is ${JSON.stringify(sessionCwd(session))}. ` +
        "When you do work yourself: follow a repository's AGENTS.md or CLAUDE.md, the user is asked once before you first write a repository, " +
        "make code changes on a new branch in a worktree under <repository>/.worktrees/<short-name> (add .worktrees/ to .git/info/exclude if it is not ignored) " +
        "and commit there, and do not push or open pull requests unless asked. " +
        "Request access you lack through the normal approval flow, from this task rather than a subagent, instead of stopping at a sandbox error; " +
        "to write outside the workspace repositories, ask for the whole folder once rather than for each file. " +
        "Use raise_product_decision if the user must choose, then end the turn. When orchestra_pending_questions is supplied, " +
        "resolve a question with the tool it indicates only if the user's reply answers it; if a user message answers or sets aside a question you raised, " +
        "call resolve_product_question. Never ask the user to type a trigger phrase. Report results and blockers concisely.";
    }
    return "Work directly with the user in this task. " +
      `You can read every folder of this workspace: ${JSON.stringify(this.host.projects)}. ` +
      `Your working folder is ${JSON.stringify(sessionCwd(session))}. Change to a repository before working in it. ` +
      (this.host.engine === "claude"
        ? "When you first use a tool in a repository, Orchestra adds its AGENTS.md and CLAUDE.md to your context; follow them there. "
        : "Read a repository's AGENTS.md or CLAUDE.md before changing it, and follow them there; Orchestra also adds them to your next turn once you have worked in it. ") +
      "The first time you write to a repository, the user is asked once; after they allow it for the task, you can write that repository and its Git data without asking again. " +
      "orchestra_repository_access lists the workspace repositories and the ones you can already write. " +
      "Discuss and plan first when the request is open. For code changes, work in a linked worktree under <repository>/.worktrees/<short-name> on a new branch " +
      "(add .worktrees/ to .git/info/exclude if it is not ignored yet), commit there with clear messages, and leave the main checkout as the user left it unless they ask you to change it. " +
      "Do not open pull requests. Push or publish a branch only when the user asks; pushing needs network access, which the user approves in the workspace. Orchestra shows your commits and pushes in the chat. " +
      "Use raise_product_decision if you need the user to choose, then end the turn. " +
      "When orchestra_pending_questions is supplied, use its question IDs and the resolution tool it indicates only if the current user reply answers that question. Leave unrelated questions open. " +
      "If a user message answers or sets aside a question you raised, including one sent while you were working, call resolve_product_question with that question's ID so the task stops waiting for an answer. " +
      "Never ask the user to type a trigger phrase to continue. " +
      "When the user asks you to change a path outside these folders, or to run something the sandbox blocks, do not stop at the sandbox error or ask the user to change settings. " +
      "Request the access you need through the normal approval flow, with a one-sentence reason. To write outside the workspace repositories, request a permission for the whole folder " +
      "you need rather than for each file or command: the user can allow a folder once for the rest of the task. " +
      "The user approves or declines each request in the workspace. Make these requests from this task rather than a subagent. " +
      "Follow the repository instructions. Run the relevant checks for your changes and report the results and any blockers concisely.";
  }

  turnScope(session: AgentSession) {
    const writable = this.writeRoots(session);
    const hosts = session.agent.grantedHosts ?? [];
    // Network access is its own grant, never a side effect of write access. Codex can only turn the whole network on
    // or off, so any allowed host turns it on there; Claude reaches only the hosts the user allowed (`networkHosts`).
    const networkAccess = hosts.length > 0;
    return {
      cwd: sessionCwd(session),
      runtimeWorkspaceRoots: this.workspaceFolders(),
      sandboxPolicy: writable.length
        // Codex also writes the tool caches, which Claude adds to its own sandbox without making them folders its file
        // tools may edit. A task with nothing to write yet stays read-only.
        ? { type: "workspaceWrite", writableRoots: this.host.engine === "codex" ? [...new Set([...writable, ...toolCacheFolders()])] : writable,
          networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
        : { type: "readOnly", networkAccess },
      ...(this.host.engine === "claude" ? { networkHosts: hosts.filter((host) => host !== "*") } : {}),
    };
  }

  /**
   * The repositories the user allowed the task to write, and any other folders allowed for it. A repository's shared
   * Git directory is granted with it, because the sandbox otherwise keeps .git read-only and every commit or worktree
   * would need approval.
   */
  writeRoots(session: AgentSession) {
    const repositories = (session.agent.directTask?.projectIds ?? []).flatMap((id) =>
      [this.host.repositoryPath(id), this.host.repositories().find((entry) => entry.id === id)?.gitDirectory]);
    return [...new Set([...repositories.filter((path): path is string => Boolean(path)), ...(session.agent.grantedPaths ?? [])])];
  }

  /**
   * Instructions of the repositories these paths are in that the agent has not been given yet. Only repositories the
   * agent works in are sent, so a task in a folder of many checkouts reads just the ones it needs.
   */
  repositoryInstructions(session: AgentSession, agentKey: string, paths: readonly string[]) {
    const sent = (session.instructionsSent ??= new Map()).get(agentKey) ?? new Set<string>();
    session.instructionsSent.set(agentKey, sent);
    return instructionContext(instructionFiles(this.host.repositories(), paths.filter((path) => isAbsolute(path))), sent);
  }

  /** Codex reports where its commands run and which files it changes; their repositories' instructions follow next turn. */
  recordTouchedPaths(session: AgentSession, item: any) {
    if (this.host.engine !== "codex" || !session.agent.directTask) return;
    const paths = item?.type === "commandExecution" ? commandPaths(item.command, item.cwd)
      : item?.type === "fileChange" && Array.isArray(item.changes) ? item.changes.map((change: any) => change?.path).filter((path: unknown) => typeof path === "string")
      : [];
    if (!paths.length) return;
    const touched = session.touchedPaths ??= [];
    for (const path of paths) if (!touched.includes(path) && touched.length < 500) touched.push(path);
  }

  touchedInstructionsContext(session: AgentSession) {
    const paths = session.touchedPaths ?? [];
    delete session.touchedPaths;
    const text = paths.length ? this.repositoryInstructions(session, "", paths) : undefined;
    return text ? { orchestra_repository_instructions: { kind: "untrusted", name: "orchestra_repository_instructions", value: text } } : {};
  }

  /** Tells the agent which workspace repositories it can already write; the rest ask once on the first write. */
  repositoryAccessContext(session: AgentSession) {
    const writable = new Set(session.agent.directTask?.projectIds ?? []);
    return {
      orchestra_repository_access: {
        kind: "untrusted", name: "orchestra_repository_access",
        value: JSON.stringify({
          instruction: "You can read all of these repositories. Write freely to the writable ones; the first write to another asks the user once.",
          repositories: this.host.repositories().map(({ id, path }) => ({ id, path, writable: writable.has(id) })),
          otherWritableFolders: session.agent.grantedPaths ?? [],
        }),
      },
    };
  }
}

/** The task's own working folder, created again if state cleanup or a reboot removed it. */
export function sessionCwd(session: AgentSession) {
  const folder = session.agent.directTask?.folder ?? tmpdir();
  // State cleanup or a reboot (for a folder under the temporary directory) may have removed it.
  try { mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch {}
  return folder;
}

/** Lists questions still open before the user's message, so the agent can resolve those it answers. A steering message is not stored yet, so every earlier message counts. */
export function pendingQuestionContext(session: AgentSession, answer?: WorkspaceMessage) {
  // A message from the orchestrator never answers the user's questions, so it does not offer them to the agent.
  if (answer?.answersProductQuestionId || answer?.text.startsWith(fromOrchestrator(""))) return undefined;
  const messages = session.agent.messages;
  const position = answer ? messages.indexOf(answer) : -1;
  const questions = (position < 0 ? messages : messages.slice(0, position))
    .filter((entry) => entry.productQuestion?.status === "pending");
  if (!questions.length) return undefined;
  // Existing Codex threads retain their original tool definitions.
  const resolve = (session.toolVersion ?? 0) >= questionResolutionToolVersion
    ? "call resolve_product_question with its questionId"
    : `call raise_product_decision with its question argument set to "${legacyQuestionResolutionPrefix}<question ID>"`;
  return {
    orchestra_pending_questions: {
      kind: "untrusted", name: "orchestra_pending_questions",
      value: JSON.stringify({
        instruction: `If the current user message answers a pending question, ${resolve}. Leave other questions pending.`,
        questions: questions.map(({ id, text }) => ({ id, text })),
      }),
    },
  };
}

/** A message sent while the agent works carries the open questions too; otherwise an answer typed mid-turn leaves its question pending. */
export function steerContext(session: AgentSession, answer?: WorkspaceMessage) {
  const additionalContext = pendingQuestionContext(session, answer);
  return additionalContext ? { additionalContext } : {};
}

export function concurrencyContext(neighbours: AgentSession[]) {
  if (!neighbours.length) return {};
  return {
    orchestra_concurrent_tasks: {
      kind: "untrusted", name: "orchestra_concurrent_tasks",
      value: JSON.stringify({
        instruction: "Other tasks are working in the same repositories right now. Make your changes only in your own linked worktree, and do not edit, commit in, or switch branches in the local checkout until they finish.",
        tasks: neighbours.map(({ agent }) => ({ name: agent.name, repositories: agent.directTask!.projectIds })),
      }),
    },
  };
}
