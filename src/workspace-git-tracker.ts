// Reports what a task does in its repositories with Git: the worktrees it creates, and its commits and pushes.
// Each turn reads the writable repositories when it starts, again shortly after each command, and once more
// when it ends; the differences become Git notes in the task's chat.
import { deleteRef, describeGitActivity, forkPoint, listWorktrees, readRefState, snapshotCheckout } from "./workspace-git-activity.ts";
import { message, type AgentSession, type GitWatch } from "./workspace-session.ts";

/** Commands often come in bursts; one reading covers the commands that finish within this window. */
const gitCheckDelayMs = 300;
/** Where a task keeps the snapshot of a checkout's contents at its first turn, per repository. */
const taskStartRef = (agentId: string) => `refs/orchestra/task-start/${agentId}`;

/** What the tracker needs from the runtime. */
export type GitActivityHost = {
  repositoryPath(projectId: string): string | undefined;
  /** Whether the session is still the task's live session in an open runtime. */
  isCurrent(session: AgentSession): boolean;
  sessions(): Iterable<AgentSession>;
  /** Whether another running task works in one of this task's repositories. */
  sharesRepositories(session: AgentSession): boolean;
  publish(): void;
};

export class GitActivityTracker {
  /** Readings in progress, so tests and shutdown can wait for them. */
  readonly pending = new Set<Promise<void>>();
  private readonly host: GitActivityHost;

  constructor(host: GitActivityHost) {
    this.host = host;
  }

  /**
   * Reads the writable repositories at turn start: branch tips and worktrees to compare against later, and the first
   * time a repository becomes writable, a snapshot of its local checkout to diff against.
   */
  async startTurn(session: AgentSession) {
    // A previous turn's last reading must not see this turn's changes as its own.
    await session.gitChain;
    const watch: GitWatch = { refs: new Map(), worktrees: new Map() };
    await Promise.all((session.agent.directTask?.projectIds ?? []).map((projectId) => this.watchRepository(session, watch, projectId)));
    session.gitWatch = watch;
  }

  /** Reads one writable repository into the watch; a first snapshot goes to `bases` when given, else to the task. */
  async watchRepository(session: AgentSession, watch: GitWatch, projectId: string, bases?: { projectId: string; base: string }[]) {
    const { agent } = session;
    const repository = this.host.repositoryPath(projectId);
    if (!repository) return;
    const [refs, worktrees] = await Promise.all([readRefState(repository), listWorktrees(repository)]);
    if (refs) watch.refs.set(projectId, refs);
    if (worktrees) watch.worktrees.set(projectId, new Set(worktrees.filter(({ main }) => !main).map(({ path }) => path)));
    if (agent.checkoutBases?.some((entry) => entry.projectId === projectId)) return;
    const base = await snapshotCheckout(repository, taskStartRef(agent.id));
    if (base && bases) bases.push({ projectId, base });
    else if (base && !agent.checkoutBases?.some((entry) => entry.projectId === projectId)) {
      agent.checkoutBases = [...(agent.checkoutBases ?? []), { projectId, base }];
    }
  }

  /** Reads the repositories shortly after a command finishes, once for a burst of commands. */
  schedule(session: AgentSession) {
    const watch = session.gitWatch;
    if (!watch) return;
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      watch.timer = undefined;
      if (session.gitWatch === watch) this.queue(session, watch);
    }, gitCheckDelayMs);
    watch.timer.unref?.();
  }

  private queue(session: AgentSession, watch: GitWatch) {
    // Git activity is informational: a failed check only misses a chat notice, and the next check sees the same commits.
    const check = (session.gitChain ?? Promise.resolve()).then(() => this.check(session, watch)).catch(() => {});
    session.gitChain = check;
    this.pending.add(check);
    void check.finally(() => this.pending.delete(check));
  }

  /**
   * Records worktrees the task created and reports its commits and pushes. A worktree belongs to the first task that
   * sees it appear while no other task works in that repository. A change Orchestra cannot attribute is left out
   * rather than shown in the wrong task.
   */
  private async check(session: AgentSession, watch: GitWatch) {
    if (!this.host.isCurrent(session)) return;
    // Read live: other tasks' readings run concurrently and may claim a worktree while this one waits for Git.
    const ownerOf = (path: string) => [...this.host.sessions()].find((other) =>
      other.agent.taskWorktrees?.some((entry) => entry.path === path));
    let changed = false;
    for (const projectId of new Set([...watch.refs.keys(), ...watch.worktrees.keys()])) {
      const repository = this.host.repositoryPath(projectId);
      if (!repository) continue;
      const shared = this.host.sharesRepositories(session);
      const [worktrees, after] = await Promise.all([listWorktrees(repository), readRefState(repository)]);
      const known = watch.worktrees.get(projectId);
      const from = session.agent.checkoutBases?.find((entry) => entry.projectId === projectId)?.base;
      for (const { path, head, branch, main } of worktrees ?? []) {
        if (main || !known || known.has(path) || !head) continue;
        known.add(path);
        if (ownerOf(path) || shared) continue;
        const base = (from && await forkPoint(repository, head, from)) || head;
        if (ownerOf(path)) continue;
        session.agent.taskWorktrees = [...(session.agent.taskWorktrees ?? []), { projectId, path, base, ...(branch ? { branch } : {}) }];
        changed = true;
      }
      const before = watch.refs.get(projectId);
      if (!before || !after) continue;
      const checkedOut = new Map((worktrees ?? []).filter(({ branch }) => branch).map((entry) => [entry.branch!, entry]));
      // A branch in a linked worktree belongs to the task that owns the worktree, and to no task if none does.
      // A branch in the local checkout, or in none, belongs to this task unless another task works here too.
      const ownsBranch = (branch: string) => {
        const entry = checkedOut.get(branch);
        return entry && !entry.main ? ownerOf(entry.path) === session : !shared;
      };
      for (const note of await describeGitActivity(repository, projectId, before, after, ownsBranch)) {
        session.agent.messages.push(message("system", note.text, "git"));
        changed = true;
      }
      watch.refs.set(projectId, after);
    }
    if (changed && this.host.isCurrent(session)) this.host.publish();
  }

  /** Ends the turn's watch with one last reading, which sees the turn's final commands. */
  finishTurn(session: AgentSession) {
    const watch = session.gitWatch;
    delete session.gitWatch;
    if (!watch) return;
    clearTimeout(watch.timer);
    this.queue(session, watch);
  }

  /** Adds repositories read into a staged watch to the task's current turn. */
  adopt(session: AgentSession, staged: GitWatch) {
    const watch = session.gitWatch ??= { refs: new Map(), worktrees: new Map() };
    for (const [key, value] of staged.refs) watch.refs.set(key, value);
    for (const [key, value] of staged.worktrees) watch.worktrees.set(key, value);
  }

  /** Deletes the task's checkout snapshots in these repositories. */
  forgetSnapshots(agentId: string, projectIds: Iterable<string>) {
    for (const projectId of projectIds) {
      const path = this.host.repositoryPath(projectId);
      if (path) void deleteRef(path, taskStartRef(agentId));
    }
  }
}
