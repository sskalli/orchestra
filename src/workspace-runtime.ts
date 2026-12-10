import { demoTasks } from "./workspace-demo.ts";
import { WorkspaceUsage } from "./workspace-usage.ts";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { AppServer, codexCommand, type ProviderServer } from "./app-server.ts";
import { ClaudeAppServer, claudeProviderId } from "./claude-app-server.ts";
import type { Event, Id, Thread, Turn } from "./app-server.ts";
import { discoverRepositories, insideFolder } from "./workspace-repositories.ts";
import type { WorkspaceRepository } from "./workspace-repositories.ts";
import { newTaskEffortFor, recordReportedModel, turnModelParams } from "./workspace-models.ts";
import type { ModelSettings, ReportedModel } from "./workspace-models.ts";
import type { SavedSession, workspaceStore } from "./workspace-store.ts";
import { defaultProject, workspaceIdentity } from "./workspace-projects.ts";
import { SkillCatalog, demoSkills, normalizeSkills, skillInputFor } from "./workspace-skills.ts";
import type { ProviderSkillsResponse, WorkspaceSkill } from "./workspace-skills.ts";
import type { WorkspaceProject } from "./workspace-projects.ts";
import { messageLength, messageLengthProblem } from "./workspace-chat-recovery.ts";
import type { DiffSource } from "./workspace-diff.ts";
import { errorText, hasSubmittedMessage, input, limitDetail, message } from "./workspace-session.ts";
import type { AgentSession, GitWatch, Run } from "./workspace-session.ts";
import { decisionTool, legacyQuestionResolutionPrefix, legacyUnresolvedSubagentPrefix, orchestratorTools, questionResolutionToolVersion, resolveQuestionTool, taskToolVersion, unresolvedSubagentPrefix } from "./workspace-agent-tools.ts";
import { alreadyWritable, approvalContext, approvalOffer, approvalSummary, commandDecline, grantFolders, networkAccessLabel } from "./workspace-approvals.ts";
import { upgradeSavedTask } from "./workspace-saved-task.ts";
import { GitActivityTracker } from "./workspace-git-tracker.ts";
import { OrchestratorTools } from "./workspace-orchestrator.ts";
import { ModelCatalogSource } from "./workspace-model-catalog.ts";
import { TurnContext, concurrencyContext, pendingQuestionContext, sessionCwd, steerContext } from "./workspace-turn-context.ts";
import type { AgentRole, ApprovalChoice, WorkspaceAgent, WorkspaceCommand, WorkspaceMessage, WorkspaceProvider, WorkspaceSnapshot } from "./workspace-types.ts";


/** How long a Codex turn waits for an unloaded skill list before sending "/name" as plain text. */
const skillLookupTimeoutMs = 5_000;
const workspaceThreadConfig = { "features.multi_agent": true, "features.multi_agent_v2": true };
const shaPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;

export class WorkspaceRuntime {
  private readonly state: WorkspaceSnapshot;
  private readonly demo: boolean;
  /** The provider's model list, kept for a while; failures are kept briefly so repeated requests do not pile up. */
  private readonly models: ModelCatalogSource;
  private readonly providerId: string;
  private readonly projects: WorkspaceProject[];
  private readonly store?: ReturnType<typeof workspaceStore>;
  private storageFailed = false;
  private releaseWorkspaceState?: () => void;
  private storageReady = false;
  /** The turn whose provider error reported the current usage limit. */
  private limitTurnId?: string;
  private readonly sessions = new Map<string, AgentSession>();
  private readonly threadSessions = new Map<string, AgentSession>();
  /**
   * The messages each orchestrator chat has read from each session, by orchestrator ID, then session ID, then message ID,
   * with the text it read, so a later read returns only messages that are new or changed.
   */
  private readonly context: TurnContext;
  private readonly orchestrator = new OrchestratorTools({
    session: (id) => this.sessions.get(id),
    sessions: () => this.sessions.values(),
    isActive: (session) => this.isActive(session),
    subtree: (session) => this.subtree(session),
    createTask: async (name) => String(await this.createDirectTask(name)),
    send: async (agentId, text) => { await this.command({ type: "send", agentId, text }); },
  });
  private readonly listeners = new Set<(snapshot: WorkspaceSnapshot) => void>();
  private server?: ProviderServer;
  private readonly engine: WorkspaceProvider;
  private readonly engineName: string;
  private usage?: WorkspaceUsage;
  private usageIssue?: string;
  private started = false;
  private closed = false;

  private readonly createServer?: () => ProviderServer;
  private skillList?: SkillCatalog;
  /** The repositories in the workspace folders, read again at each turn start. */
  private repositories: WorkspaceRepository[] = [];
  private repositoryScan?: Promise<void>;
  /** Git readings in progress, so closing and tests can wait for them. */
  private readonly git = new GitActivityTracker({
    repositoryPath: (projectId) => this.repositoryPath(projectId),
    isCurrent: (session) => this.sessions.get(session.agent.id) === session && !this.closed,
    sessions: () => this.sessions.values(),
    sharesRepositories: (session) => this.concurrentTasks(session).length > 0,
    publish: () => this.publish(),
  });

  constructor({ cwd, projects = [defaultProject(cwd)], demo = false, modelProvider = "openai", engine = "codex", store, createServer }: {
    cwd: string;
    projects?: WorkspaceProject[];
    demo?: boolean;
    modelProvider?: string;
    engine?: WorkspaceProvider;
    /** Replaces the provider connection, for tests. */
    createServer?: () => ProviderServer;
    store?: ReturnType<typeof workspaceStore>;
  }) {
    if (!projects.length || new Set(projects.map((project) => project.id)).size !== projects.length ||
        new Set(projects.map((project) => resolve(project.path))).size !== projects.length) {
      throw new Error("Workspace projects must have unique IDs and paths.");
    }
    this.projects = projects.map((project) => ({ id: project.id, path: resolve(project.path) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const path = this.projects[0].path;
    this.demo = demo;
    this.engine = engine;
    this.context = new TurnContext({
      engine, projects: this.projects,
      repositories: () => this.repositories,
      repositoryPath: (id) => this.repositoryPath(id),
    });
    this.createServer = createServer;
    this.engineName = engine === "claude" ? "Claude" : "Codex";
    this.providerId = engine === "claude" ? claudeProviderId : modelProvider;
    this.models = new ModelCatalogSource({
      demo, engine, engineName: this.engineName, providerId: this.providerId,
      server: () => this.available ? this.server : undefined,
    });
    this.store = demo ? undefined : store;
    this.state = {
      project: { name: this.projects.length === 1 ? basename(path) : "Workspace", path },
      projects: this.projects,
      workspaceKey: workspaceIdentity(this.projects),
      modelProvider,
      provider: { name: engine, state: demo ? "demo" : "connecting" },
      agents: [],
    };
    if (demo) this.seedDemo();
  }

  private setProvider(state: WorkspaceSnapshot["provider"]["state"], detail?: string) {
    // The model list is fetched again once the provider is back.
    if (state !== "ready") this.models.clear();
    this.state.provider = { name: this.state.provider.name, state, message: detail };
  }

  snapshot(): WorkspaceSnapshot {
    const usage = this.usage ?? (this.usageIssue ? new WorkspaceUsage() : undefined);
    const state = this.state;
    if (!usage) return structuredClone(state);
    const { total, byAgent, unattributedTokens } = usage.summary();
    return structuredClone({
      ...state, usage: { total, byAgent, unattributedTokens, issue: this.usageIssue },
    });
  }

  /** Every task reads all workspace folders, so the skills of all of them apply. */
  private skillCatalog() {
    // Claude Code loads project skills only from its working folder, each task's own folder, so it offers the user's
    // skills; Codex lists every workspace folder's skills.
    const cwds = this.engine === "claude" ? [tmpdir()] : this.context.workspaceFolders();
    return this.skillList ??= new SkillCatalog(async () => normalizeSkills(
      await this.server!.call<ProviderSkillsResponse>("skills/list", { cwds }, 30_000)));
  }

  /** The skills and slash commands the engine offers for "/" autocomplete. */
  async skills(): Promise<WorkspaceSkill[]> {
    if (this.demo) return demoSkills;
    if (!this.server || this.closed) throw new Error(`${this.engineName} is still starting.`);
    return this.skillCatalog().list();
  }

  /** Message input; Codex also gets the skill item for a leading "/skill", since it does not parse slash names itself. */
  private async userInput(text: string, message: string) {
    if (this.engine !== "codex" || !message.startsWith("/")) return input(text);
    const catalog = this.skillCatalog();
    // A scope nobody opened the menu for has no list yet; load it rather than silently dropping the skill.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const skills = catalog.known ?? await Promise.race([
      catalog.list().catch(() => undefined),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), skillLookupTimeoutMs); }),
    ]);
    clearTimeout(timer);
    return [...input(text), ...skillInputFor(message, skills)];
  }

  usageExport() {
    if (!this.usage) return undefined;
    return { version: 1, modelProvider: this.providerId, ...this.usage.snapshot() };
  }

  /** Directories the chat may show local images from: the agent's own task worktrees and repositories first, then every other configured repository and task worktree. */
  imageRoots(agentId?: string) {
    const agents = this.state.agents;
    const worktrees = (agent: WorkspaceAgent) => (agent.taskWorktrees ?? []).map(({ path }) => path);
    let owner = agents.find(({ id }) => id === agentId);
    for (let depth = 0; owner?.parentId && depth < 16; depth++) owner = agents.find(({ id }) => id === owner!.parentId) ?? owner;
    const own = owner ? [...worktrees(owner),
      ...(owner.directTask?.projectIds ?? []).map((id) => this.repositoryPath(id))] : [];
    return [...new Set([...own, ...this.projects.map(({ path }) => path), ...agents.flatMap(worktrees)]
      .filter((path): path is string => typeof path === "string" && path.length > 0))];
  }

  private trackUsage(update: (usage: WorkspaceUsage) => void) {
    if (!this.usage) return;
    try {
      update(this.usage);
    } catch {
      this.usage = undefined;
      this.usageIssue = "Usage tracking is unavailable because its local records could not be read or saved.";
    }
  }

  private trackTurn(session: AgentSession, threadId: string, turnId: string, entry: WorkspaceMessage, recovered = false) {
    this.trackUsage((usage) => usage.registerTurn(threadId, turnId, {
      agentId: session.agent.id,
      runId: entry.id,
      model: session.agent.modelSettings?.reportedModel ?? session.agent.modelSettings?.requestedModel,
    }, recovered));
  }

  subscribe(listener: (snapshot: WorkspaceSnapshot) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async start() {
    if (this.started || this.closed) return;
    this.started = true;
    if (this.demo) return;
    let saved: SavedSession[] | undefined;
    try {
      this.releaseWorkspaceState = this.store?.reserveProcess?.();
      saved = this.store?.load();
      if (saved) this.restore(saved);
      this.storageReady = true;
    } catch (error) {
      this.releaseWorkspaceState?.();
      delete this.releaseWorkspaceState;
      this.storageFailed = true;
      this.setProvider("error", errorText(error));
      this.publish();
      return;
    }
    try {
      this.usage = new WorkspaceUsage(this.store?.usagePath, this.store?.previousUsagePath);
      this.trackUsage((usage) => usage.retainAgents([...this.sessions.keys()]));
    } catch {
      this.usageIssue = "Usage tracking is unavailable because its local records could not be read.";
    }
    // The topbar lists the repositories found in the workspace folders without waiting for the first turn.
    void this.refreshRepositories();
    const server: ProviderServer = this.createServer?.() ?? (this.engine === "claude"
      ? new ClaudeAppServer(this.store?.claudeJournalPath, undefined, { readableRoots: [...(this.store ? [this.store.attachmentsPath] : []), ...this.projects.map(({ path }) => path)] })
      : new AppServer(this.state.project.path));
    this.server = server;
    server.onEvent = (event) => this.onEvent(event);
    server.onRequest = (event) => this.onRequest(event);
    server.onFailure = (error) => {
      const detail = errorText(error);
      this.setProvider("error", detail);
      for (const session of this.sessions.values()) {
        if (session.run) {
          session.recovery = { messageId: session.run.message.id, turnId: session.run.turn?.id };
          this.finish(session, false, detail);
        }
      }
      this.publish();
    };
    try {
      await server.call("initialize", {
        clientInfo: { name: "orchestra_workspace", title: "Orchestra", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      server.notify("initialized");
      if (this.providerId === "openai") {
        const { account } = await server.call<{ account?: { type: string } }>("account/read", { refreshToken: false });
        if (account?.type !== "chatgpt") {
          this.setProvider("signed-out", `Sign in to ${this.engineName} with ChatGPT: run \`${codexCommand()} login\`, then restart the workspace.`);
          this.publish();
          return;
        }
      }
      for (const entry of saved ?? []) {
        if (entry.agent.archivedAt) continue;
        if (entry.agent.nativeChild) {
          await this.resumeNativeChild(this.sessions.get(entry.agent.id)!);
          continue;
        }
        if (entry.threadId && this.sessions.get(entry.agent.id)?.threadId === entry.threadId) {
          await this.resumeThread(entry);
        } else if (entry.agent.directTask) {
          const session = this.sessions.get(entry.agent.id)!;
          try {
            await this.attachThread(session);
            delete session.agent.unavailableReason;
          } catch (error) {
            session.agent.unavailableReason = errorText(error);
          }
        }
      }
      if (!this.storageFailed && !this.closed) {
        if (this.state.provider.state !== "usage-limit") this.setProvider("ready");
        // Listing Codex skills is cheap; knowing them lets a typed "/skill" message carry its skill item.
        if (this.engine === "codex") void this.skills().catch(() => {});
      }
    } catch (error) {
      this.setProvider("error", errorText(error));
    }
    this.publish();
  }

  async close() {
    for (const session of this.sessions.values()) this.expireCommandApprovals(session.run);
    this.persist();
    this.closed = true;
    for (const session of this.sessions.values()) clearTimeout(session.run?.demoTimer);
    this.listeners.clear();
    try {
      await this.server?.close();
    } finally {
      this.releaseWorkspaceState?.();
      delete this.releaseWorkspaceState;
    }
  }

  async command(command: WorkspaceCommand) {
    if (this.closed) throw new Error("The workspace is closed.");
    if (command.type === "createTask") return this.createDirectTask(command.name, command);
    const session = this.sessions.get(command.agentId);
    if (!session) throw new Error("This conversation no longer exists.");
    if (session.agent.nativeChild) throw new Error(`Use the owning task to interact with this ${this.engineName} subagent.`);
    if (command.type === "rename") {
      this.renameTask(session, command.name);
      return;
    }
    if (command.type === "archive" || command.type === "restore" || command.type === "delete") {
      await this.lifecycle(session, command);
      return;
    }
    if (!this.isActive(session)) throw new Error("Restore this archived conversation before messaging it.");
    if (command.type === "setModel") {
      await this.setModel(session, command);
      return;
    }
    if (command.type === "resolveProductQuestion") {
      this.markProductQuestionResolved(session, command.questionId);
      return;
    }
    if (command.type === "resolveCommandApproval") {
      await this.resolveCommandApproval(session, command.requestId, command.decision);
      return;
    }
    if (command.type === "cancel") {
      await this.interrupt(session);
      return;
    }
    // Queued messages have not reached the provider, so changing them never needs it.
    if (command.type === "deleteQueuedMessage") {
      this.deleteQueuedMessage(session, command.messageId);
      return;
    }
    if (command.type === "editMessage" && session.queue.some(({ id }) => id === command.messageId)) {
      this.editQueuedMessage(session, command.messageId, command.text);
      return;
    }
    if (session.rewinding) throw new Error("Wait for the edited message to be sent.");
    if (!this.available || session.agent.unavailableReason) {
      throw new Error(session.agent.unavailableReason ?? this.state.provider.message ?? "The provider is unavailable.");
    }
    if (!this.demo && !session.threadId) throw new Error(`This ${this.engineName} conversation is still opening or failed to open.`);
    if (command.type === "resumeQueue") {
      if (!session.agent.queuePaused || !session.queue.length || session.run) throw new Error("There is no paused queue to resume.");
      session.agent.queuePaused = false;
      this.drain(session);
      return;
    }
    if (command.type === "steerQueuedMessage") {
      await this.steerQueuedMessage(session, command.messageId);
      return;
    }
    if (command.type !== "send" && command.type !== "steer" && command.type !== "answerProductQuestion" && command.type !== "editMessage") {
      throw new Error("Unknown workspace command.");
    }
    const text = typeof command.text === "string" ? command.text.trim() : "";
    if (!text) throw new Error("Enter a message.");
    const question = command.type === "answerProductQuestion"
      ? session.agent.messages.find(({ id }) => id === command.questionId) : undefined;
    const tooLong = messageLengthProblem(text, question ? messageLength(this.answerPrefix(question.text)) : 0);
    if (tooLong) throw new Error(tooLong);
    if (command.type === "editMessage") {
      await this.editMessage(session, command.messageId, text);
      return;
    }
    if (command.type === "steer") {
      await this.steer(session, text);
      return;
    }
    if (command.type === "answerProductQuestion") {
      await this.answerProductQuestion(session, command.questionId, text);
      return;
    }
    const next = message("user", text);
    session.agent.messages.push(next);
    await this.enqueue(session, next);
  }

  private async answerProductQuestion(session: AgentSession, questionId: string, text: string) {
    const question = session.agent.directTask
      ? session.agent.messages.find((entry) => entry.id === questionId)
      : undefined;
    if (question?.productQuestion?.status !== "pending") {
      throw new Error("This product question is no longer awaiting an answer in this task.");
    }
    const answer = { ...message("user", text), answersProductQuestionId: question.id, state: "queued" as const };
    question.productQuestion = { status: "answered", answerMessageId: answer.id };
    session.agent.messages.push(answer);
    const live = this.acceptsLiveMessages(session);
    if (!live) session.queue.push(answer);
    if (!this.persist()) {
      if (!live) session.queue.pop();
      session.agent.messages.pop();
      question.productQuestion = { status: "pending" };
      this.publish(false);
      throw new Error("Orchestra could not save the answer. The question remains pending.");
    }
    if (live) {
      if (await this.deliverToWaitingTurn(session, answer, this.answerInput(session, answer))) return;
      session.queue.push(answer);
    }
    if (!this.drain(session)) this.update(session);
  }

  private queuedMessage(session: AgentSession, messageId: string) {
    const entry = session.queue.find(({ id }) => id === messageId);
    if (!entry || entry.state !== "queued") throw new Error("This message was already sent, so it can no longer be changed here.");
    return entry;
  }

  private editQueuedMessage(session: AgentSession, messageId: string, value: string) {
    const entry = this.queuedMessage(session, messageId);
    const text = value.trim();
    if (!text) throw new Error("Enter a message.");
    const tooLong = messageLengthProblem(text, 0);
    if (tooLong) throw new Error(tooLong);
    const previous = entry.text;
    entry.text = text;
    if (!this.persist()) {
      entry.text = previous;
      this.publish(false);
      throw new Error("Orchestra could not save the edited message.");
    }
    this.publish(false);
  }

  private deleteQueuedMessage(session: AgentSession, messageId: string) {
    const entry = this.queuedMessage(session, messageId);
    const queueIndex = session.queue.indexOf(entry);
    const messageIndex = session.agent.messages.indexOf(entry);
    // Deleting a queued answer reopens its product question.
    const question = entry.answersProductQuestionId
      ? session.agent.messages.find(({ id }) => id === entry.answersProductQuestionId) : undefined;
    const answered = question?.productQuestion;
    session.queue.splice(queueIndex, 1);
    if (messageIndex >= 0) session.agent.messages.splice(messageIndex, 1);
    if (question && answered?.status === "answered" && answered.answerMessageId === entry.id) question.productQuestion = { status: "pending" };
    if (!session.queue.length) session.agent.queuePaused = false;
    if (!this.persist()) {
      session.queue.splice(queueIndex, 0, entry);
      if (messageIndex >= 0) session.agent.messages.splice(messageIndex, 0, entry);
      if (question) question.productQuestion = answered;
      this.update(session, false);
      throw new Error("Orchestra could not save the change. The message is still queued.");
    }
    this.update(session, false);
  }

  /**
   * Sends a queued message into the running turn instead of waiting for it to end. It leaves the queue while the steer
   * is in flight, so the turn ending meanwhile does not also start it; a rejected steer puts it back in its place.
   */
  private async steerQueuedMessage(session: AgentSession, messageId: string) {
    const entry = this.queuedMessage(session, messageId);
    const run = session.run;
    if (!session.agent.canSteer || !run || (!this.demo && !run.turn)) throw new Error("There is no active turn to steer.");
    const queueIndex = session.queue.indexOf(entry);
    session.queue.splice(queueIndex, 1);
    let warning: string | undefined;
    if (!this.demo) {
      try {
        const steerInput = await this.userInput(this.answerInput(session, entry), entry.text);
        await this.server!.call("turn/steer", { threadId: session.threadId, expectedTurnId: run.turn!.id, input: steerInput,
          ...steerContext(session, entry) });
      } catch (error) {
        if (errorText(error) === "Timed out calling turn/steer") {
          warning = `${this.engineName} did not acknowledge this steering message. It may have received it; avoid resending until the turn result is clear.`;
        } else {
          session.queue.splice(Math.min(queueIndex, session.queue.length), 0, entry);
          if (!this.drain(session)) this.update(session, false);
          throw new Error(session.run === run
            ? `${this.engineName} did not take the message, so it stays queued. ${errorText(error)}`
            : "The turn ended before the message reached it, so it stays queued.");
        }
      }
    } else {
      this.scheduleDemo(session, run);
    }
    // The agent reads it now, so it moves to the end of the conversation.
    const messages = session.agent.messages;
    const position = messages.indexOf(entry);
    if (position >= 0) messages.splice(position, 1);
    delete entry.state;
    entry.createdAt = Date.now();
    messages.push(entry);
    if (warning) messages.push(message("system", warning, "warning"));
    if (!session.queue.length) session.agent.queuePaused = false;
    this.update(session);
  }

  /**
   * Rewinds the conversation to just before a user message that started a turn, then sends the edited text as a new
   * turn. The provider drops that turn and every later one from the thread; files on disk are not reverted.
   */
  private async editMessage(session: AgentSession, messageId: string, text: string) {
    const original = session.agent.messages.find(({ id }) => id === messageId);
    if (!session.agent.directTask || original?.role !== "user" || !original.turnId) {
      throw new Error("Only a message you sent that started a turn can be edited.");
    }
    if (session.run || session.queue.length || session.opening) {
      throw new Error("Wait for the current turn and queued messages to finish before editing a message.");
    }
    session.rewinding = true;
    try {
      if (!this.demo) await this.server!.call("thread/revert", { threadId: session.threadId, beforeTurnId: original.turnId });
    } catch (error) {
      throw new Error(`${this.engineName} could not rewind the conversation, so nothing changed. ${errorText(error)}`);
    } finally {
      session.rewinding = false;
    }
    const messages = session.agent.messages;
    const index = messages.indexOf(original);
    if (index < 0 || !this.isActive(session)) throw new Error("This conversation changed while the message was being edited.");
    const removed = new Set(messages.splice(index).map(({ id }) => id));
    // The rewound conversation may have lost repository instructions sent after that point; send them again when needed.
    delete session.instructionsSent;
    // It may also have lost what an orchestrator read from other sessions, so its next reads return their latest messages.
    this.orchestrator.forgetReadsOf(session.agent.id);
    // A question whose answer was removed is open again; the edited message may answer it.
    for (const entry of messages) {
      if (entry.productQuestion?.status === "answered" && removed.has(entry.productQuestion.answerMessageId)) {
        entry.productQuestion = { status: "pending" };
      }
    }
    session.agent.status = "idle";
    const next = message("user", text);
    messages.push(next);
    await this.enqueue(session, next);
  }

  /** A turn kept open only for background subagents takes new messages now instead of queueing them behind the subagents. */
  private acceptsLiveMessages(session: AgentSession) {
    return Boolean(!this.demo && session.run?.turn && (session.run.awaitingSubagents || session.run.awaitingCommands) && session.agent.canSteer &&
      !session.agent.queuePaused && !session.queue.length);
  }

  private async deliverToWaitingTurn(session: AgentSession, entry: WorkspaceMessage, text: string) {
    const run = session.run;
    if (!run?.turn || !this.acceptsLiveMessages(session)) return false;
    try {
      const steerInput = await this.userInput(text, entry.text);
      await this.server!.call("turn/steer", { threadId: session.threadId, expectedTurnId: run.turn.id, input: steerInput,
        ...steerContext(session, entry) });
    } catch {
      return false;
    }
    delete entry.state;
    this.update(session);
    return true;
  }

  private taskName(name: string) {
    const title = typeof name === "string" ? name.trim() : "";
    if (!title || title.length > 60) throw new Error("Provide a task name of up to 60 characters.");
    return title;
  }

  private renameTask({ agent }: AgentSession, name: string) {
    if (agent.lifecycleBusy) throw new Error("Wait for the current task action to finish before renaming.");
    const title = this.taskName(name);
    const previousName = agent.name;
    if (title === previousName) return;
    agent.name = title;
    if (!this.persist()) {
      agent.name = previousName;
      this.publish(false);
      throw new Error("Orchestra could not save the task name.");
    }
    this.publish(false);
  }

  /** Applies a model or effort choice; on Codex a cleared effort becomes the new model's default. */
  private async setModel({ agent }: AgentSession, change: { model?: string | null; effort?: string | null }) {
    if (agent.lifecycleBusy) throw new Error("Wait for the current task action to finish before changing the model.");
    const next = await this.models.choose(agent.modelSettings ?? this.models.defaults(), change);
    if (agent.lifecycleBusy) throw new Error("Wait for the current task action to finish before changing the model.");
    const previous = agent.modelSettings;
    agent.modelSettings = next;
    if (!this.persist()) {
      agent.modelSettings = previous;
      this.publish(false);
      throw new Error("Orchestra could not save the model choice.");
    }
    this.publish(false);
  }

  /** Lists the models and reasoning efforts the provider offers, for the picker. */
  listModels() {
    return this.models.list();
  }

  private async createDirectTask(name: string, choice: { model?: string | null; effort?: string | null; orchestrator?: boolean } = {}) {
    if (!this.available || this.demo || this.storageFailed) {
      throw new Error(`${this.engineName} must be ready to create a task.`);
    }
    // Asking twice for the orchestrator, for example from two windows, opens the same chat.
    const orchestrator = choice.orchestrator ? [...this.sessions.values()]
      .find((entry) => entry.agent.orchestrator && this.isActive(entry)) : undefined;
    if (orchestrator) return orchestrator.agent.id;
    const title = this.taskName(name);
    if ([...this.sessions.values()].filter((entry) => this.isActive(entry)).length >= 30) {
      throw new Error("The workspace has reached its 30-session limit.");
    }
    // New tasks start at a fixed effort so the choice shown before and after the first turn is the same.
    const initial = this.models.defaults();
    const effort = choice.effort !== undefined ? choice.effort
      // The picker has normally loaded the list already; without it, avoid starting a provider just to ask.
      : newTaskEffortFor(choice.model === undefined ? initial.requestedModel : choice.model, this.models.cached());
    const modelSettings = await this.models.choose(initial, { ...choice, ...(effort ? { effort } : {}) });
    const session = this.createAgent(randomUUID(), title, "worker");
    const folder = this.store ? join(this.store.taskFoldersPath, session.agent.id) : join(tmpdir(), "orchestra-tasks", session.agent.id);
    session.agent.directTask = { projectIds: [], folder };
    if (choice.orchestrator) session.agent.orchestrator = true;
    session.agent.modelSettings = modelSettings;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      await this.attachThread(session);
      if (this.storageFailed) throw new Error("Orchestra could not save the new task.");
      return session.agent.id;
    } catch (error) {
      this.sessions.delete(session.agent.id);
      if (session.threadId) this.threadSessions.delete(session.threadId);
      this.state.agents = this.state.agents.filter((agent) => agent !== session.agent);
      this.publish();
      throw error;
    }
  }

  /** Where a task's edits can be reviewed. Subagent chats show their task's changes. */
  diffSources(agentId: string): DiffSource[] | undefined {
    let session = this.sessions.get(agentId);
    if (!session) return undefined;
    const visited = new Set([agentId]);
    while (!session.agent.directTask && session.agent.parentId && !visited.has(session.agent.parentId)) {
      visited.add(session.agent.parentId);
      const parent = this.sessions.get(session.agent.parentId);
      if (!parent) break;
      session = parent;
    }
    const { agent } = session;
    if (!agent.directTask?.projectIds.length) return [];
    const sources: DiffSource[] = [];
    const add = (source: DiffSource) => {
      if (!sources.some(({ path }) => path === source.path)) sources.push(source);
    };
    for (const projectId of agent.directTask.projectIds) {
      const path = this.repositoryPath(projectId);
      if (!path) continue;
      const checkout = agent.checkoutBases?.find((entry) => entry.projectId === projectId);
      if (checkout) add({ projectId, mode: "checkout", path, base: checkout.base });
      for (const entry of agent.taskWorktrees ?? []) {
        if (entry.projectId === projectId) add({ projectId, mode: "worktree", path: entry.path, base: entry.base, ...(entry.branch ? { branch: entry.branch } : {}) });
      }
    }
    return sources;
  }

  private isActive(session: AgentSession) {
    return this.sessions.get(session.agent.id) === session && !session.agent.archivedAt && !session.agent.lifecycleBusy;
  }

  private subtree(root: AgentSession) {
    const ids = new Set([root.agent.id]);
    let previous = 0;
    while (previous !== ids.size) {
      previous = ids.size;
      for (const entry of this.sessions.values()) {
        if (entry.agent.parentId && ids.has(entry.agent.parentId)) ids.add(entry.agent.id);
      }
    }
    return [...this.sessions.values()].filter((entry) => ids.has(entry.agent.id));
  }

  private async lifecycle(root: AgentSession, command: Extract<WorkspaceCommand, { type: "archive" }> | { type: "restore" | "delete"; agentId: string }) {
    if (this.storageFailed) throw new Error("Resolve the workspace storage failure before changing tasks.");
    if (!this.demo && this.state.provider.state === "connecting") throw new Error("Wait for workspace recovery to finish.");
    const affected = this.subtree(root);
    if (command.type === "restore") {
      if (!root.agent.archivedAt) throw new Error("This agent is not archived.");
      // The workspace has one orchestrator chat at a time.
      if (root.agent.orchestrator && [...this.sessions.values()].some((entry) => entry.agent.orchestrator && this.isActive(entry))) {
        throw new Error("Archive the current orchestrator chat before restoring this one.");
      }
    }
    if (affected.some((entry) => entry.agent.lifecycleBusy || entry.opening)) throw new Error("Wait for the current lifecycle or conversation-opening operation to finish.");
    if (command.type !== "restore" && affected.some((entry) => entry.recovery || /active (?:writer|turn)|still be running|unresolved|not acknowledged/i.test(entry.agent.unavailableReason ?? ""))) {
      throw new Error("This task has unresolved provider work. Restart and reconcile it before archiving or deleting.");
    }
    if (command.type !== "restore" && affected.some((entry) => entry.agent.nativeChild && entry.agent.status === "working")) {
      throw new Error(`Wait for the ${this.engineName} subagents to finish before archiving or deleting this task.`);
    }
    const running = affected.filter((entry) => entry.run || entry.agent.status === "working");
    if (command.type === "delete" && running.length) {
      throw new Error("Stop and archive this task before deleting running work.");
    }
    if (command.type === "archive" && running.length && !command.stopRunning) {
      throw new Error("This task has running work. Choose Stop and archive.");
    }
    for (const entry of affected) { entry.agent.lifecycleBusy = true; delete entry.agent.lifecycleBlockedReason; }
    this.publish();
    try {
      if (command.type === "archive") {
        const stopped = await Promise.allSettled(running.map(async (entry) => {
          await this.interrupt(entry);
          const deadline = Date.now() + 10_000;
          while (entry.run && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
          if (entry.run || entry.recovery) throw new Error("Stopping could not be confirmed. The task remains visible; restart to reconcile provider work.");
        }));
        const failed = stopped.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        if (affected.some((entry) => entry.run || entry.recovery) ||
            this.subtree(root).some((entry) => entry.agent.nativeChild && (!affected.includes(entry) || entry.agent.status === "working"))) {
          throw new Error("Unresolved work remains. The task has not been archived.");
        }
        const now = Date.now();
        const previous = affected.map((entry) => {
          const { archivedAt, canSteer, canCancel, queuePaused } = entry.agent;
          return { entry, agent: { archivedAt, canSteer, canCancel, queuePaused } };
        });
        for (const entry of affected) {
          entry.agent.archivedAt ??= now;
          entry.agent.canSteer = false;
          entry.agent.canCancel = false;
          entry.agent.queuePaused = entry.queue.length > 0;
        }
        if (!this.persist()) {
          for (const { entry, agent } of previous) Object.assign(entry.agent, agent);
          throw new Error("Archiving could not be saved. The task remains visible; resolve the storage failure before trying again.");
        }
        this.orchestrator.forget(affected);
      } else if (command.type === "delete") {
        const ids = new Set(affected.map((entry) => entry.agent.id));
        const previousAgents = [...this.state.agents];
        const previousSessions = [...this.sessions.entries()];
        const previousThreads = [...this.threadSessions.entries()];
        for (const entry of affected) {
          this.sessions.delete(entry.agent.id);
          if (entry.threadId) this.threadSessions.delete(entry.threadId);
        }
        this.state.agents = this.state.agents.filter((entry) => !ids.has(entry.id));
        if (!this.persist()) {
          this.sessions.clear();
          for (const [id, entry] of previousSessions) this.sessions.set(id, entry);
          this.threadSessions.clear();
          for (const [id, entry] of previousThreads) this.threadSessions.set(id, entry);
          this.state.agents = previousAgents;
          throw new Error("Deletion could not be saved. The conversations were kept; resolve the storage failure before trying again.");
        }
        this.trackUsage((usage) => usage.removeAgents([...ids]));
        this.orchestrator.forget(affected);
        for (const entry of affected) {
          this.git.forgetSnapshots(entry.agent.id, entry.agent.directTask?.projectIds ?? []);
          const folder = entry.agent.directTask?.folder;
          if (folder && this.store && dirname(folder) === this.store.taskFoldersPath) {
            // Best effort: the task is already deleted; a folder that cannot be removed only stays on disk.
            try { rmSync(folder, { recursive: true, force: true }); } catch {}
          }
        }
      } else {
        const archiveDates = affected.map((entry) => entry.agent.archivedAt);
        for (const entry of affected) {
          if (!entry.agent.archivedAt) continue;
          delete entry.agent.archivedAt;
          if (!this.demo && this.available) {
            if (entry.threadId && !this.threadSessions.has(entry.threadId)) {
              if (entry.agent.nativeChild) await this.resumeNativeChild(entry);
              else await this.resumeThread({ agent: entry.agent, threadId: entry.threadId, toolVersion: entry.toolVersion });
            } else if (!entry.threadId && entry.agent.directTask) {
              try { await this.attachThread(entry); delete entry.agent.unavailableReason; }
              catch (error) { entry.agent.unavailableReason = errorText(error); }
            }
          }
        }
        if (!this.persist()) {
          affected.forEach((entry, index) => { entry.agent.archivedAt = archiveDates[index]; });
          throw new Error("Restoring could not be saved. The conversations remain archived; resolve the storage failure before trying again.");
        }
      }
    } catch (error) {
      root.agent.lifecycleBlockedReason = errorText(error);
      throw error;
    } finally {
      for (const entry of affected) delete entry.agent.lifecycleBusy;
      this.publish();
    }
  }

  private async enqueue(session: AgentSession, next: WorkspaceMessage) {
    if (!this.isActive(session)) throw new Error("This agent is archived or being removed.");
    if (this.acceptsLiveMessages(session) && await this.deliverToWaitingTurn(session, next, next.text)) return;
    if (session.run || session.agent.queuePaused || session.queue.length) {
      next.state = "queued";
      session.queue.push(next);
      this.update(session);
      if (this.demo && session.run) this.scheduleDemo(session, session.run);
      if (!session.run) this.drain(session);
      return;
    }
    await this.begin(session, next);
  }

  private get available() {
    // A usage limit is reported per turn. Sending again is how the user retries, so it does not block.
    const { state } = this.state.provider;
    return state === "ready" || state === "demo" || state === "usage-limit";
  }

  private persist() {
    if (!this.store || !this.storageReady || this.storageFailed) return !this.storageFailed;
    try {
      this.store.save([...this.sessions.values()].map(({ agent, threadId, freshThread, run, recovery, toolVersion }) => ({
        toolVersion,
        agent,
        threadId: agent.nativeChild || agent.archivedAt || run || recovery || (!freshThread && hasSubmittedMessage(agent)) ? threadId : undefined,
        run: run ? { messageId: run.message.id, turnId: run.turn?.id } : recovery,
      })));
      return true;
    } catch (error) {
      this.storageFailed = true;
      this.setProvider("error", `Workspace changes could not be saved. ${errorText(error)}`);
      return false;
    }
  }

  private publish(save = true) {
    if (save && !this.closed) this.persist();
    if (this.closed || !this.listeners.size) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { this.listeners.delete(listener); }
    }
  }

  private update(session: AgentSession, save = true) {
    session.agent.queueDepth = session.queue.length;
    const running = Boolean(session.run?.turn || (this.demo && session.run));
    session.agent.canSteer = this.available && running;
    session.agent.canCancel = this.available && running;
    if (session.run) session.agent.status = "working";
    this.publish(save);
  }

  private createAgent(id: string, name: string, role: AgentRole, parentId?: string, goal?: string) {
    const parent = parentId ? this.sessions.get(parentId) : undefined;
    const agent: WorkspaceAgent = { id, name, role, parentId, goal, projectId: parent?.agent.projectId,
      status: "idle", messages: [], queueDepth: 0, canSteer: false };
    const session: AgentSession = { agent, queue: [], stream: new Map() };
    this.state.agents.push(agent);
    this.sessions.set(id, session);
    return session;
  }

  private restore(saved: SavedSession[]) {
    const entries = new Map(saved.map((entry) => [entry.agent.id, entry]));
    const configuredIds = new Set(this.projects.map(({ id }) => id));
    for (const { agent } of saved) {
      upgradeSavedTask(agent);
      if (agent.directTask) {
        const invalidRootIds = agent.directTask.projectIds.filter((id) => this.projects.some((project) => id === `${project.id}/`));
        if (invalidRootIds.length) {
          agent.directTask.projectIds = agent.directTask.projectIds.filter((id) => !invalidRootIds.includes(id));
          if (agent.projectId && invalidRootIds.includes(agent.projectId)) delete agent.projectId;
          agent.messages.push(message("system", "Orchestra cleared an invalid write permission for the workspace folder. Your conversation is kept; writing to a repository will ask for permission again.", "notice"));
        }
        // A single-repository workspace keeps its tasks when only the repository's ID changes.
        const [only] = agent.directTask.projectIds;
        if (this.projects.length === 1 && agent.directTask.projectIds.length === 1 && !configuredIds.has(only) && !only.includes("/")) {
          if (agent.projectId) agent.projectId = this.projects[0].id;
          agent.directTask.projectIds = [this.projects[0].id];
          for (const entry of [...(agent.taskWorktrees ?? []), ...(agent.checkoutBases ?? [])]) entry.projectId = this.projects[0].id;
        }
        // Tasks saved before workspace-wide access ran in their first selected repository, or a temporary folder.
        agent.directTask.folder ??= agent.directTask.projectIds.length
          ? this.projects.find(({ id }) => id === agent.directTask!.projectIds[0])?.path ?? tmpdir() : tmpdir();
        const ids = agent.directTask.projectIds;
        if (agent.parentId || agent.nativeChild || new Set(ids).size !== ids.length ||
            ids.some((id) => !configuredIds.has(id) && !this.nestedRepositoryPath(id))) {
          throw new Error(`Saved task ${agent.name} has an invalid repository scope.`);
        }
        // A location Orchestra cannot use is left out of the changes view rather than blocking the workspace.
        if (agent.taskWorktrees) {
          agent.taskWorktrees = Array.isArray(agent.taskWorktrees) ? agent.taskWorktrees.filter((entry) => entry &&
            ids.includes(entry.projectId) && typeof entry.path === "string" && isAbsolute(entry.path) && shaPattern.test(entry.base) &&
            (entry.branch === undefined || typeof entry.branch === "string")) : undefined;
        }
        if (agent.checkoutBases) {
          agent.checkoutBases = Array.isArray(agent.checkoutBases) ? agent.checkoutBases.filter((entry) => entry &&
            ids.includes(entry.projectId) && shaPattern.test(entry.base)) : undefined;
        }
      } else {
        let parent = agent.parentId ? entries.get(agent.parentId)?.agent : undefined;
        const visited = new Set([agent.id]);
        while (parent?.nativeChild && !visited.has(parent.id)) {
          visited.add(parent.id);
          parent = parent.parentId ? entries.get(parent.parentId)?.agent : undefined;
        }
        if (!agent.nativeChild || !parent?.directTask) {
          throw new Error(`Saved subagent ${agent.name} has an invalid task parent.`);
        }
        agent.projectId = parent.projectId;
      }
    }
    for (const { agent, threadId, run, toolVersion } of saved) {
      const session = this.createAgent(agent.id, agent.name, "worker", agent.parentId, agent.goal);
      Object.assign(session.agent, agent, {
        projectId: agent.projectId, canSteer: false, canCancel: false, lifecycleBusy: undefined, awaitingSubagents: undefined, awaitingCommands: undefined, reconnecting: undefined,
      });
      session.threadId = agent.nativeChild || agent.archivedAt || run || hasSubmittedMessage(agent) ? threadId : undefined;
      session.toolVersion = toolVersion;
      session.recovery = run;
      session.queue = agent.messages.filter((entry) => entry.state === "queued");
      // Earlier versions stored a map color for each subagent.
      delete (session.agent as { color?: unknown }).color;
      for (const entry of agent.messages) {
        if (entry.commandApproval?.status === "pending") entry.commandApproval.status = "expired";
        if (entry.state === "streaming" || entry.id === run?.messageId) entry.state = "failed";
      }
      session.agent.queueDepth = session.queue.length;
      session.agent.queuePaused = session.queue.length > 0;
      if (!agent.nativeChild && agent.status === "working") {
        session.agent.status = "error";
        session.agent.messages.push(message("system", "Orchestra restarted during this turn. Check the conversation before sending it again.", "action"));
      }
    }
  }

  private async resumeThread({ agent, threadId, run, toolVersion }: SavedSession) {
    const session = this.sessions.get(agent.id)!;
    if (threadId) {
      this.trackUsage((usage) => usage.registerThread(threadId, false, agent.id));
      const entry = run && agent.messages.find((message) => message.id === run.messageId);
      const turnId = run?.turnId;
      if (entry && turnId) this.trackTurn(session, threadId, turnId, entry, true);
      this.trackUsage((usage) => usage.markResumedThread(threadId, turnId));
    }
    type RecoveredTurn = Turn & { items?: { id: string; type: string; text?: string }[] };
    try {
      const settings = session.agent.modelSettings ?? this.models.defaults();
      const response = await this.server!.call<ReportedModel & {
        thread: Thread & { status?: { type: string }; turns?: RecoveredTurn[] };
        modelProvider: string;
        initialTurnsPage?: { data: RecoveredTurn[] };
      }>("thread/resume", {
        threadId, cwd: sessionCwd(session), modelProvider: this.providerId,
        model: settings.reportedModel ?? settings.requestedModel,
        ...this.threadPermissions(),
        config: workspaceThreadConfig,
        developerInstructions: this.context.instructions(session),
        // Codex keeps a thread's tools; the Claude engine needs them again after a restart.
        ...(this.engine === "claude" && toolVersion === taskToolVersion ? { dynamicTools: this.taskTools(session) } : {}),
        excludeTurns: true,
        initialTurnsPage: { limit: 8, itemsView: "full" },
      });
      const { thread, modelProvider, initialTurnsPage } = response;
      if (thread.id !== threadId || modelProvider !== this.providerId || this.threadSessions.has(thread.id)) {
        throw new Error(`${this.engineName} returned an unexpected saved thread.`);
      }
      const turns = initialTurnsPage?.data ?? thread.turns;
      const turn = run?.turnId && turns?.find((entry) => entry.id === run.turnId);
      const unacknowledged = run && !run.turnId;
      if (thread.status?.type === "active" || turn && turn.status === "inProgress" ||
          unacknowledged && turns?.some(({ status }) => status === "inProgress")) {
        throw new Error(`${this.engineName} still reports an active turn. Check again after restarting the workspace.`);
      }
      const idleWithoutTurnId = unacknowledged && thread.status?.type === "idle";
      if (run && !idleWithoutTurnId && (!turn || !["completed", "failed", "interrupted"].includes(turn.status))) {
        throw new Error(`${this.engineName} has not confirmed the outcome of the saved turn. Restart Orchestra to check again.`);
      }
      this.recordModelSettings(session, settings, response);
      delete session.agent.unavailableReason;
      delete session.recovery;
      this.threadSessions.set(thread.id, session);
      session.toolVersion = toolVersion;
      if (run && idleWithoutTurnId) {
        const submitted = session.agent.messages.find(({ id }) => id === run.messageId);
        if (submitted?.answersProductQuestionId) this.reopenProductQuestion(session, submitted);
        session.agent.messages.push(message("system",
          `${this.engineName} reports the conversation is idle but did not confirm whether the previous message ran. Check the conversation and the repositories before retrying.`, "notice"));
      }
      if (turn && turn.status === "completed") {
        session.agent.status = "done";
        const submitted = session.agent.messages.find((entry) => entry.id === run?.messageId);
        if (submitted) delete submitted.state;
        for (const item of turn.items ?? []) {
          if (item.type !== "agentMessage" || typeof item.text !== "string") continue;
          this.recordNativeReply(session, item.id, item.text, null);
        }
        session.agent.messages.push(message("system", `${this.engineName} confirmed that the interrupted turn completed.`, "success"));
      }
      if (run && turn && (turn.status === "failed" || turn.status === "interrupted")) {
        const answer = session.agent.messages.find(({ id }) => id === run.messageId);
        if (answer?.answersProductQuestionId) {
          answer.state = turn.status === "interrupted" ? "cancelled" : "failed";
          this.reopenProductQuestion(session, answer);
        }
      }
    } catch (error) {
      session.agent.unavailableReason = errorText(error);
      session.agent.status = "error";
      session.agent.messages.push(message("system", `Unable to resume this ${this.engineName} conversation. ${session.agent.unavailableReason}`, "error"));
    }
  }

  /** The task's own working folder, fixed for the task, since a Claude Code session resumes only in its folder. */
  private threadPermissions() {
    return {
      runtimeWorkspaceRoots: this.context.workspaceFolders(),
      sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user",
    };
  }

  /** A repository found inside a plain workspace folder, by its `<folder ID>/<relative path>` ID. */
  private nestedRepositoryPath(id: string) {
    const project = this.projects.find((entry) => id.startsWith(entry.id + "/"));
    if (!project) return undefined;
    const path = resolve(project.path, id.slice(project.id.length + 1));
    return insideFolder(project.path, path) && path !== project.path ? path : undefined;
  }

  /** Where a repository the task may write is, by its ID. */
  private repositoryPath(id: string) {
    return this.repositories.find((entry) => entry.id === id)?.path ?? this.projects.find((entry) => entry.id === id)?.path ??
      this.nestedRepositoryPath(id);
  }

  /** Reads the workspace folders' repositories again, once at a time, so checkouts added since are known. */
  private refreshRepositories() {
    this.repositoryScan ??= discoverRepositories(this.projects).then((found) => {
      this.repositories = found;
      // A folder holding no repository still shows, so the topbar never loses a configured folder.
      const listed = [...found.map(({ id, path }) => ({ id, path })),
        ...this.projects.filter((project) => !found.some((repository) => repository.projectId === project.id))]
        .sort((a, b) => a.id.localeCompare(b.id));
      if (JSON.stringify(listed) !== JSON.stringify(this.state.repositories)) {
        this.state.repositories = listed;
        this.publish(false);
      }
    })
      // A failed scan keeps the repositories found last time; the next refresh tries again.
      .catch(() => {}).finally(() => { this.repositoryScan = undefined; });
    return this.repositoryScan;
  }

  /** The tools a task's thread starts with; the orchestrator also gets the session tools. */
  private taskTools(session: AgentSession) {
    return [decisionTool, resolveQuestionTool, ...(session.agent.orchestrator ? orchestratorTools : [])];
  }

  private recordModelSettings(session: AgentSession, settings: ModelSettings, response: ReportedModel) {
    const expectedModel = settings.reportedModel ?? settings.requestedModel;
    if (expectedModel && response.model && response.model !== expectedModel) {
      session.agent.messages.push(message("system",
        `${this.engineName} reported model ${response.model} instead of ${expectedModel}. Check the provider configuration if this was unexpected.`, "notice"));
    }
    session.agent.modelSettings = recordReportedModel(settings, response);
  }

  private async attachThread(session: AgentSession) {
    session.opening = true;
    try {
    const settings = session.agent.modelSettings ?? this.models.defaults();
    const response = await this.server!.call<ReportedModel & { thread: Thread; modelProvider: string }>("thread/start", {
      cwd: sessionCwd(session),
      model: settings.reportedModel ?? settings.requestedModel,
      modelProvider: this.providerId,
      ...this.threadPermissions(),
      config: workspaceThreadConfig,
      ephemeral: false,
      dynamicTools: this.taskTools(session),
      developerInstructions: this.context.instructions(session),
    });
    const { thread, modelProvider } = response;
    if (modelProvider !== this.providerId || this.threadSessions.has(thread.id)) throw new Error(`${this.engineName} returned an unexpected thread.`);
    this.recordModelSettings(session, settings, response);
    session.threadId = thread.id;
    this.trackUsage((usage) => usage.registerThread(thread.id, true, session.agent.id));
    session.freshThread = true;
    session.toolVersion = taskToolVersion;
    this.threadSessions.set(thread.id, session);
    this.publish();
    } finally { session.opening = false; }
  }

  /** The agent links the user's reply to a question it raised, including a reply sent while the turn ran. */
  private resolveProductQuestion(session: AgentSession, questionId: unknown) {
    const run = session.run;
    if (!session.agent.directTask || !run) {
      throw new Error("Only a reply in this task can resolve a pending product question.");
    }
    const messages = session.agent.messages;
    const answer = messages.findLast((entry) => entry.role === "user" && entry.state !== "queued" && !entry.answersProductQuestionId);
    const question = answer && messages.slice(0, messages.indexOf(answer)).find(({ id }) => id === questionId);
    if (!answer || question?.productQuestion?.status !== "pending") throw new Error("Choose a pending question from before the user's latest reply in the current task.");
    question.productQuestion = { status: "answered", answerMessageId: answer.id };
    answer.answersProductQuestionId = question.id;
    if (!this.persist()) {
      this.reopenProductQuestion(session, answer);
      delete answer.answersProductQuestionId;
      this.publish(false);
      throw new Error("Orchestra could not save the answer. The question remains pending.");
    }
    this.publish(false);
  }

  /** The user clears a question by hand, for example after answering it in a message the agent did not link. */
  private markProductQuestionResolved(session: AgentSession, questionId: unknown) {
    const question = session.agent.messages.find(({ id }) => id === questionId);
    if (question?.productQuestion?.status !== "pending") throw new Error("This question is no longer pending.");
    question.productQuestion = { status: "resolved" };
    if (!this.persist()) {
      question.productQuestion = { status: "pending" };
      this.publish(false);
      throw new Error("Orchestra could not save the change. The question remains pending.");
    }
    this.publish(false);
  }

  private reopenProductQuestion(session: AgentSession, answer: WorkspaceMessage) {
    if (!answer.answersProductQuestionId) return;
    const question = session.agent.messages.find(({ id }) => id === answer.answersProductQuestionId);
    if (question?.productQuestion?.status === "answered" && question.productQuestion.answerMessageId === answer.id) {
      question.productQuestion = { status: "pending" };
    }
  }

  private answerInput(session: AgentSession, entry: WorkspaceMessage) {
    if (!entry.answersProductQuestionId) return entry.text;
    const question = session.agent.messages.find(({ id }) => id === entry.answersProductQuestionId);
    return question?.productQuestion ? this.answerPrefix(question.text) + entry.text : entry.text;
  }

  private answerPrefix(question: string) {
    return `My answer to this product decision:\n\n${question}\n\nAnswer: `;
  }

  private async begin(session: AgentSession, next: WorkspaceMessage) {
    if (!this.isActive(session)) return;
    const run: Run = { message: next };
    session.run = run;
    delete next.state;
    this.update(session);
    if (this.storageFailed) {
      this.finish(session, false, "The turn was paused because Orchestra could not save it.");
      return;
    }
    if (this.demo) {
      next.turnId = randomUUID();
      this.scheduleDemo(session, run);
      return;
    }
    await this.refreshRepositories();
    if (session.run !== run) return;
    await this.git.startTurn(session);
    if (session.run !== run) return;
    const neighbours = this.concurrentTasks(session);
    if (neighbours.length) {
      session.agent.messages.push(message("system", `${neighbours.map(({ agent }) => agent.name).join(", ")} ${neighbours.length === 1 ? "is" : "are"} also working in ${
        [...new Set(neighbours.flatMap(({ agent }) => agent.directTask!.projectIds).filter((id) => session.agent.directTask?.projectIds.includes(id)))].join(", ")
      }. This task was asked to work only in its own worktree and leave the local checkout alone meanwhile.`, "warning"));
      this.publish();
    }
    try {
      const turnInput = await this.userInput(this.answerInput(session, next), next.text);
      if (session.run !== run) return;
      const { turn } = await this.server!.call<{ turn: Turn }>("turn/start", {
        threadId: session.threadId,
        approvalPolicy: "on-request",
        ...turnModelParams(session.agent.modelSettings),
        ...this.context.turnScope(session),
        input: turnInput,
        additionalContext: { ...this.context.repositoryAccessContext(session), ...this.context.touchedInstructionsContext(session),
          ...pendingQuestionContext(session, next), ...concurrencyContext(neighbours) },
      });
      session.freshThread = false;
      next.turnId ??= turn.id;
      if (session.threadId) this.trackTurn(session, session.threadId, turn.id, next);
      if (session.run === run) {
        run.turn ??= turn;
        this.update(session);
      }
    } catch (error) {
      if (session.run === run) {
        if (errorText(error) === "Timed out calling turn/start") {
          session.agent.queuePaused = true;
          session.agent.messages.push(message("system", `${this.engineName} did not acknowledge this turn in time. It may still be running. Queued messages are paused; wait for a provider update or restart to reconcile before retrying.`, "warning"));
          this.update(session);
          return;
        }
        this.finish(session, false, errorText(error));
      }
    }
  }

  private async interrupt(session: AgentSession) {
    const run = session.run;
    if (!run) throw new Error("There is no active turn to stop.");
    if (this.demo) {
      clearTimeout(run.demoTimer);
      this.finish(session, false, "The turn was stopped.", true);
      return;
    }
    if (!run.turn || !session.threadId) throw new Error(`Wait for ${this.engineName} to acknowledge the turn before stopping it.`);
    if (run.interrupting) return;
    run.interrupting = true;
    try {
      await this.server!.call("turn/interrupt", { threadId: session.threadId, turnId: run.turn.id });
    } catch (error) {
      run.interrupting = false;
      throw error;
    }
  }

  private async steer(session: AgentSession, text: string) {
    if (!session.agent.canSteer) throw new Error("There is no active turn to steer.");
    if (!this.demo) {
      try {
        const expectedTurnId = session.run!.turn!.id;
        const steerInput = await this.userInput(text, text);
        await this.server!.call("turn/steer", {
        threadId: session.threadId,
        expectedTurnId,
        input: steerInput,
        ...steerContext(session),
        });
      } catch (error) {
        if (errorText(error) === "Timed out calling turn/steer") {
          session.agent.messages.push(message("user", text));
          session.agent.messages.push(message("system", `${this.engineName} did not acknowledge this steering message. It may have received it; avoid resending until the turn result is clear.`, "warning"));
          this.update(session);
          return;
        }
        throw error;
      }
    } else {
      this.scheduleDemo(session, session.run!);
    }
    session.agent.messages.push(message("user", text));
    this.update(session);
  }

  private finish(session: AgentSession, completed: boolean, detail?: string, cancelled = false) {
    const directTaskRun = session.run;
    this.expireCommandApprovals(directTaskRun);
    if (session.run && !completed) {
      const answer = session.run.message;
      answer.state = cancelled ? "cancelled" : "failed";
      if (!session.recovery) this.reopenProductQuestion(session, answer);
    }
    delete session.run;
    delete session.agent.awaitingSubagents;
    delete session.agent.awaitingCommands;
    delete session.agent.reconnecting;
    if (session.agent.canCancel !== undefined) session.agent.canCancel = false;
    this.settleStream(session, completed ? undefined : cancelled ? "cancelled" : "failed");
    this.git.finishTurn(session);
    session.agent.status = completed ? "done" : cancelled ? "idle" : "error";
    if (detail) session.agent.messages.push(message("system", detail, completed || cancelled ? "notice" : "error"));
    if (!completed && session.queue.length) {
      // Pause follow-ups, and put a failed plain message back first so Resume queue sends it in order.
      session.agent.queuePaused = true;
      const failed = directTaskRun?.message;
      // Skip it when the outcome is uncertain (recovery pending): the turn may have run, so resending could repeat it.
      if (!cancelled && !session.recovery && failed && failed.state === "failed" &&
          !failed.answersProductQuestionId) {
        const again: WorkspaceMessage = { ...message("user", failed.text), state: "queued" };
        const position = session.agent.messages.indexOf(session.queue[0]);
        session.queue.unshift(again);
        if (position >= 0) session.agent.messages.splice(position, 0, again);
        else session.agent.messages.push(again);
      }
    }
    if (!completed || !this.drain(session)) this.update(session);
    return completed;
  }

  private drain(session: AgentSession) {
    if (!this.isActive(session) || !this.available || session.run || session.agent.queuePaused ||
        session.agent.unavailableReason || (!this.demo && !session.threadId) || !session.queue.length) return false;
    void this.begin(session, session.queue.shift()!);
    return true;
  }

  private async resumeNativeChild(session: AgentSession) {
    const threadId = session.threadId;
    const parent = session.agent.parentId ? this.sessions.get(session.agent.parentId) : undefined;
    const mayStillBeRunning = session.agent.status === "working" ||
      (session.agent.unavailableReason?.startsWith(unresolvedSubagentPrefix) || session.agent.unavailableReason?.startsWith(legacyUnresolvedSubagentPrefix));
    try {
      if (!threadId || !parent?.threadId) throw new Error(`The parent ${this.engineName} thread is unavailable.`);
      const { thread } = await this.server!.call<{ thread: Thread & {
        parentThreadId?: string; status?: { type: string };
        turns?: (Turn & { items?: { id: string; type: string; text?: string }[] })[];
      } }>("thread/read", { threadId, includeTurns: true });
      if (thread.id !== threadId || thread.parentThreadId !== parent.threadId) {
        throw new Error(`${this.engineName} reported a different parent for this subagent.`);
      }
      const last = thread.turns?.at(-1);
      if (mayStillBeRunning && thread.status?.type !== "active" && thread.status?.type !== "idle" &&
          (!last || !["completed", "failed", "interrupted"].includes(last.status))) {
        throw new Error(`${this.engineName} has not confirmed that the subagent stopped.`);
      }
      this.threadSessions.set(threadId, session);
      this.trackUsage((usage) => usage.registerThread(threadId, false, session.agent.id));
      for (const turn of thread.turns ?? []) {
        for (const item of turn.items ?? []) {
          if (item.type === "agentMessage" && typeof item.text === "string") this.recordNativeReply(session, item.id, item.text, null);
        }
      }
      if (thread.status?.type === "active") session.agent.status = "working";
      else if (mayStillBeRunning) {
        session.agent.status = last?.status === "completed" ? "done" : last?.status === "failed" ? "error" : "idle";
      }
      delete session.agent.unavailableReason;
    } catch (error) {
      const detail = errorText(error);
      session.agent.unavailableReason = mayStillBeRunning ? unresolvedSubagentPrefix + detail : detail;
      if (mayStillBeRunning) session.agent.status = "error";
    }
  }

  private recordNativeReply(session: AgentSession, itemId: string | undefined, text: string, createdAt?: number | null) {
    const existing = itemId && session.agent.messages.find((entry) => entry.providerItemId === itemId);
    // A provider can complete a reply item with no text, for example before a tool call; it is not a message.
    if (!text.trim()) {
      if (existing) this.dropMessage(session, existing);
      if (itemId) session.stream.delete(itemId);
      return;
    }
    if (existing) {
      existing.text = text;
      delete existing.state;
      session.stream.delete(itemId);
    } else {
      session.agent.messages.push({ ...message("assistant", text, undefined, createdAt), providerItemId: itemId });
    }
  }

  private dropMessage(session: AgentSession, entry: WorkspaceMessage) {
    const index = session.agent.messages.indexOf(entry);
    if (index >= 0) session.agent.messages.splice(index, 1);
  }

  /** Ends streamed replies with the turn; one that never received visible text is dropped. */
  private settleStream(session: AgentSession, state: WorkspaceMessage["state"]) {
    for (const entry of session.stream.values()) {
      if (!entry.text.trim()) this.dropMessage(session, entry);
      else if (state) entry.state = state;
      else delete entry.state;
    }
    session.stream.clear();
  }

  private registerNativeChild(parent: AgentSession, threadId: string, name?: string | null, model?: string | null, role?: string | null) {
    if (!threadId || threadId.length > 200) return;
    let child = this.threadSessions.get(threadId);
    if (child && (!child.agent.nativeChild || child.agent.parentId !== parent.agent.id)) return;
    if (!child) {
      const id = `native:${threadId}`;
      if (this.sessions.has(id)) return;
      child = this.createAgent(id, name || `${this.engineName} subagent`, "worker", parent.agent.id);
      Object.assign(child.agent, { nativeChild: true, projectId: parent.agent.projectId, status: "working" });
      child.threadId = threadId;
      this.threadSessions.set(threadId, child);
      this.trackUsage((usage) => usage.registerThread(threadId, true, id));
    }
    if (name) child.agent.name = name;
    if (model) child.agent.modelSettings = { reportedModel: model, source: "provider-default" };
    if (role === "lead" || role === "coder" || role === "reviewer" || role === "tester" || role === "designer" || role === "analyser" || role === "pm") {
      child.agent.duty = role;
    }
    return child;
  }

  private recordNativeActivity(parent: AgentSession, item: NonNullable<Event["params"]["item"]>) {
    if (!item.agentThreadId || !["started", "interacted", "interrupted", "completed"].includes(item.kind ?? "")) return;
    const child = this.registerNativeChild(parent, item.agentThreadId, item.agentNickname, item.model, item.agentRole);
    if (!child) return;
    if (item.agentPath && child.agent.name === `${this.engineName} subagent`) child.agent.name = item.agentPath;
    if (item.kind === "interrupted") child.agent.status = "idle";
    else if (item.kind === "completed" && child.agent.status !== "error") child.agent.status = "done";
    this.publish();
  }

  /** The task a subagent works for, through any subagents in between. */
  private taskOf(session: AgentSession) {
    let owner: AgentSession | undefined = session;
    const visited = new Set<string>();
    while (owner?.agent.nativeChild && owner.agent.parentId && !visited.has(owner.agent.id)) {
      visited.add(owner.agent.id);
      owner = this.sessions.get(owner.agent.parentId);
    }
    return owner?.agent.directTask ? owner : undefined;
  }

  private onNativeEvent(session: AgentSession, method: string, params: Event["params"]) {
    if (session.agent.archivedAt) return;
    if (method === "turn/started" || method === "turn/completed" || method === "thread/tokenUsage/updated") {
      const turnId = params.turn?.id ?? params.turnId;
      if (turnId && session.threadId) {
        let owner = this.sessions.get(session.agent.parentId!);
        while (owner?.agent.nativeChild) owner = this.sessions.get(owner.agent.parentId!);
        const entry = owner?.run?.message;
        this.trackUsage((usage) => usage.registerTurn(session.threadId!, turnId, {
          agentId: session.agent.id, runId: entry?.id ?? turnId,
          model: session.agent.modelSettings?.reportedModel,
        }));
      }
      if (method === "thread/tokenUsage/updated") return;
      session.agent.status = method === "turn/started" ? "working"
        : params.turn?.status === "completed" ? "done" : params.turn?.status === "interrupted" ? "idle" : "error";
      if (method === "turn/completed") {
        this.settleStream(session, session.agent.status === "done" ? undefined : "failed");
      }
      this.publish();
    }
    if (method === "error" && !params.willRetry) {
      session.agent.status = "error";
      session.agent.messages.push(message("system", errorText(params.error?.message ?? params.message ?? `${this.engineName} subagent reported an error.`), "error"));
      this.publish();
      return;
    }
    const item = params.item;
    if (method === "item/started" || method === "item/completed") {
      const task = this.taskOf(session);
      if (task) this.context.recordTouchedPaths(task, item);
    }
    if (method === "item/started" && item?.type === "fileChange" && item.id && Array.isArray(item.changes)) {
      // A subagent's file change is approved on its task's card, which must list the files.
      const run = this.taskOf(session)?.run;
      const files = item.changes.map((change) => change?.path);
      if (run && files.length <= 200 && files.every((path) => typeof path === "string")) {
        (run.fileChanges ??= new Map()).set(item.id, files as string[]);
      }
      return;
    }
    if (method === "item/agentMessage/delta" && params.itemId) {
      const { delta } = params as typeof params & { delta?: string };
      if (typeof delta !== "string") return;
      let entry = session.stream.get(params.itemId);
      if (!entry) {
        entry = { ...message("assistant", ""), state: "streaming", providerItemId: params.itemId };
        session.stream.set(params.itemId, entry);
        session.agent.messages.push(entry);
      }
      entry.text += delta;
      this.publish(false);
    } else if (method === "item/completed" && item?.type === "agentMessage" && typeof item.text === "string") {
      this.recordNativeReply(session, item.id, item.text);
      this.publish();
    } else if (method === "item/completed" && item?.type === "commandExecution") {
      // A subagent's command may have committed or added a worktree for its task.
      const task = this.taskOf(session);
      if (task) this.git.schedule(task);
    }
  }

  private onEvent({ method, params }: Event) {
    if (method === "skills/changed") {
      this.skillList?.invalidate();
      return;
    }
    const session = params.threadId ? this.threadSessions.get(params.threadId) : undefined;
    const approvalRun = session?.agent.nativeChild ? this.taskOf(session)?.run : session?.run;
    if (method === "serverRequest/resolved" && approvalRun && params.requestId !== undefined) {
      const approval = approvalRun.commandApprovals?.get(params.requestId)?.message.commandApproval;
      if (approval?.status === "pending") {
        approval.status = "expired";
        this.publish();
      }
      return;
    }
    if (method === "thread/notice") {
      // The engine reports something the user must see that is not the agent's own reply, such as a stopped background command.
      const { kind, message: text } = params as typeof params & { kind?: string; message?: string };
      if (session && !session.agent.archivedAt && typeof text === "string" && text.trim()) {
        session.agent.messages.push(message("system", text, kind === "error" || kind === "notice" ? kind : "warning"));
        this.publish();
      }
      return;
    }
    const startedThread = method === "thread/started" ? params.thread : undefined;
    if (startedThread?.parentThreadId) {
      const parent = this.threadSessions.get(startedThread.parentThreadId);
      if (parent && !parent.agent.archivedAt && (parent.agent.directTask || parent.agent.nativeChild)) {
        this.registerNativeChild(parent, startedThread.id, startedThread.agentNickname, undefined, startedThread.agentRole);
        this.publish();
      }
    }
    if (session && !session.agent.archivedAt && (session.agent.directTask || session.agent.nativeChild) &&
        (method === "item/started" || method === "item/completed") && params.item?.type === "subAgentActivity") {
      this.recordNativeActivity(session, params.item);
      return;
    }
    if (session?.agent.nativeChild) {
      this.onNativeEvent(session, method, params);
      if (method !== "thread/tokenUsage/updated") return;
    }
    if (method === "thread/tokenUsage/updated") {
      const { threadId, turnId, tokenUsage } = params;
      if (threadId && turnId) {
        this.trackUsage((usage) => usage.observe(threadId, turnId, tokenUsage));
        this.publish(false);
      }
      return;
    }
    if (method === "error") {
      const detail = errorText(params.error?.message ?? params.message ?? `${this.engineName} reported an error.`);
      const limit = limitDetail(this.engineName, detail, params.error);
      const run = session?.run;
      const ownTurn = !!run && (!run.turn || !params.turnId || params.turnId === run.turn.id);
      if (limit) {
        // Keep the reason visible; the workspace stays usable and recovers on the next successful turn.
        this.limitTurnId = typeof params.turnId === "string" ? params.turnId : run?.turn?.id;
        this.setProvider("usage-limit", limit);
      }
      // A retry belongs to one task's turn; the other tasks and the provider connection stay usable.
      if (session && ownTurn && params.willRetry) session.agent.reconnecting = detail;
      else if (session && ownTurn) delete session.agent.reconnecting;
      this.publish(false);
      return;
    }
    if (!session?.run) return;
    if (method === "turn/waiting") {
      const { turnId, subagents, commands } = params as typeof params & { subagents?: number; commands?: number };
      if (!session.run.turn || turnId !== session.run.turn.id) return;
      const count = typeof subagents === "number" && subagents > 0 ? subagents : undefined;
      const commandCount = typeof commands === "number" && commands > 0 ? commands : undefined;
      session.run.awaitingSubagents = count;
      session.run.awaitingCommands = commandCount;
      if (count) session.agent.awaitingSubagents = count;
      else delete session.agent.awaitingSubagents;
      if (commandCount) session.agent.awaitingCommands = commandCount;
      else delete session.agent.awaitingCommands;
      this.publish(false);
      return;
    }
    if ((method === "turn/started" || method === "turn/completed") && params.threadId && params.turn &&
        (!session.run.turn || session.run.turn.id === params.turn.id)) {
      this.trackTurn(session, params.threadId, params.turn.id, session.run.message);
    }
    if (method === "turn/started" && params.turn && !session.run.turn) {
      session.freshThread = false;
      session.run.turn = params.turn;
      session.run.message.turnId ??= params.turn.id;
      this.update(session);
    }
    if (method === "turn/completed" && params.turn && (!session.run.turn || params.turn.id === session.run.turn.id)) {
      const completed = params.turn.status === "completed";
      const cancelled = params.turn.status === "interrupted";
      if (this.state.provider.state === "usage-limit") {
        // Clear the limit after any successful turn, or when a later turn fails for another reason.
        const limited = params.turn.id === this.limitTurnId ||
          !!limitDetail(this.engineName, errorText(params.turn.error?.message ?? ""), params.turn.error);
        if (completed || (!cancelled && !limited)) {
          delete this.limitTurnId;
          this.setProvider("ready");
        }
      }
      if (cancelled) session.agent.queuePaused = session.queue.length > 0;
      const detail = params.turn.error?.message ?? (cancelled ? "The turn was interrupted." : "The turn did not complete.");
      this.finish(session, completed, completed ? undefined : errorText(detail), cancelled);
      return;
    }
    if (!session.run.turn || params.turnId !== session.run.turn.id) return;
    if (session.agent.reconnecting && method !== "thread/status/changed") {
      // Any progress on the turn means the provider retry succeeded.
      delete session.agent.reconnecting;
      this.publish(false);
    }
    if (method === "item/started" || method === "item/completed") this.context.recordTouchedPaths(session, params.item);
    if (method === "item/started" && params.item?.type === "fileChange" && params.item.id && Array.isArray(params.item.changes)) {
      const files = params.item.changes.map((change) => change?.path);
      // An unlisted path leaves the request without a reviewable file list, so it is declined.
      if (files.length <= 200 && files.every((path) => typeof path === "string")) {
        (session.run.fileChanges ??= new Map()).set(params.item.id, files as string[]);
      }
    }
    if (method === "item/agentMessage/delta" && params.itemId) {
      const { delta } = params as typeof params & { delta?: string };
      if (typeof delta !== "string") return;
      let entry = session.stream.get(params.itemId);
      if (!entry) {
        entry = { ...message("assistant", ""), state: "streaming", providerItemId: params.itemId };
        session.stream.set(params.itemId, entry);
        session.agent.messages.push(entry);
      }
      entry.text += delta;
      this.publish(false);
    }
    if (method === "item/completed" && params.item?.type === "commandExecution") this.git.schedule(session);
    if (method === "item/completed" && params.item?.type === "agentMessage") {
      const { id, text } = params.item as typeof params.item & { id?: string };
      if (typeof text !== "string") return;
      const entry = id ? session.stream.get(id) : undefined;
      if (!text.trim()) {
        if (entry) this.dropMessage(session, entry);
        if (id) session.stream.delete(id);
      } else if (entry) {
        entry.text = text;
        delete entry.state;
        session.stream.delete(id!);
      } else session.agent.messages.push({ ...message("assistant", text), providerItemId: id });
      this.publish();
    }
  }

  private receiveApproval(id: Id, method: string, asker: AgentSession | undefined, params: Event["params"]) {
    // A subagent's request is shown on its task's card, naming the subagent, while that task's turn runs.
    const child = asker?.agent.nativeChild ? asker : undefined;
    const session = child ? this.taskOf(child) : asker;
    const run = session?.run;
    if (run?.commandApprovals?.has(id)) return;
    const offer = approvalOffer(method, child ? { ...params, requestedBy: params.requestedBy ?? child.agent.name } : params, run?.fileChanges);
    const decline = offer?.responses.decline ?? (method === "item/permissions/requestApproval"
      ? { permissions: {}, scope: "turn" }
      : method === "item/commandExecution/requestApproval" ? commandDecline(params).response : { decision: "decline" });
    if (!offer || !session?.agent.directTask || !this.isActive(session) || !run?.turn || (!child && run.turn.id !== params.turnId) ||
        run.interrupting || !params.itemId || this.storageFailed || !this.available) {
      this.server!.reply(id, decline);
      const notice = child ?? session;
      if (notice && this.isActive(notice) && (notice.agent.directTask || notice.agent.nativeChild)) {
        notice.agent.messages.push(message("system", child
          ? "Orchestra declined a permission request from this subagent because its task is not running a turn that can show it."
          : "Orchestra declined a permission request it could not show for review.", "warning"));
        this.publish();
      }
      return;
    }
    // A write the task was already allowed, asked again only because the running turn started before the grant.
    if (offer.responses.approve && alreadyWritable(offer.view, this.context.writeRoots(session))) {
      this.server!.reply(id, offer.responses.approve);
      return;
    }
    const choices = (["approve", "approveForSession", "decline"] as const).filter((choice) => offer.responses[choice]);
    const context = approvalContext(child ?? session, child ? undefined : run.message);
    const grant = choices.includes("approveForSession") ? grantFolders(session, offer.view, this.context.writeRoots(session), this.repositories) : { folders: [], repositories: [] };
    const request: WorkspaceMessage = {
      ...message("system", offer.view.summary ?? approvalSummary(offer.view.kind!), "action"),
      commandApproval: { status: "pending", ...offer.view, ...(context ? { context } : {}),
        ...(grant.folders.length ? { grantPaths: grant.folders } : {}),
        ...(grant.repositories.length ? { grantRepositories: grant.repositories } : {}), choices },
    };
    (run.commandApprovals ??= new Map()).set(id, { message: request, responses: offer.responses });
    session.agent.messages.push(request);
    if (!this.persist()) {
      request.commandApproval!.status = "expired";
      this.server!.reply(id, decline);
    }
    this.publish(false);
  }

  private async resolveCommandApproval(session: AgentSession, requestId: string, decision: ApprovalChoice) {
    if (this.demo) {
      const approval = session.agent.messages.find(({ id }) => id === requestId)?.commandApproval;
      if (approval?.status !== "pending" || !approval.choices?.includes(decision)) throw new Error("This approval is no longer pending.");
      approval.status = decision === "decline" ? "declined" : decision === "approveForSession" ? "approved-for-session" : "approved";
      this.publish();
      return;
    }
    const run = session.run;
    const pending = [...(run?.commandApprovals ?? [])].find(([, request]) => request.message.id === requestId);
    if (run?.interrupting) throw new Error("This turn is stopping.");
    if (!run || !pending || pending[1].message.commandApproval?.status !== "pending") {
      throw new Error("This approval is no longer pending.");
    }
    const [id, entry] = pending;
    const { message: request, responses } = entry;
    let chosen = responses[decision];
    if (!chosen) throw new Error(`${this.engineName} did not offer that choice for this request.`);
    if (entry.resolving) throw new Error("This approval is already being applied.");
    const approval = request.commandApproval!;
    const granting = decision !== "decline";
    const task = session.agent.directTask!;
    // A repository allowed for the task is tracked from before its first write: its branches, worktrees and a
    // snapshot of its checkout, so the changes view and Git notes include that write.
    const repositories = decision === "approveForSession"
      ? (approval.grantRepositories ?? []).filter((repository) => !task.projectIds.includes(repository) && this.repositoryPath(repository)) : [];
    // Read into a staged watch; it joins the task only once the grant is saved, so a dropped grant leaves no baseline.
    const staged: GitWatch = { refs: new Map(), worktrees: new Map() };
    const stagedBases: { projectId: string; base: string }[] = [];
    const discardStaged = () => this.git.forgetSnapshots(session.agent.id, stagedBases.map(({ projectId }) => projectId));
    if (repositories.length) {
      entry.resolving = true;
      try {
        await Promise.all(repositories.map((repository) => this.git.watchRepository(session, staged, repository, stagedBases)));
      } finally {
        entry.resolving = false;
      }
      if (session.run !== run || run.interrupting || run.commandApprovals?.get(id) !== entry || approval.status !== "pending") {
        discardStaged();
        throw new Error("This approval is no longer pending.");
      }
    }
    const previousBases = session.agent.checkoutBases;
    // Allowing a network request for the task lets later turns reach that host without asking again.
    const previousHosts = session.agent.grantedHosts;
    const host = decision === "approveForSession" && approval.network ? (approval.network === networkAccessLabel ? "*" : approval.network) : undefined;
    if (host && !previousHosts?.includes(host)) session.agent.grantedHosts = [...(previousHosts ?? []), host];
    // Allowing a request for the task also lets later turns write its folders without asking again.
    const previousGrants = session.agent.grantedPaths;
    const previousRepositories = task.projectIds;
    const repositoryFolders = new Set(repositories.flatMap((repository) =>
      [this.repositoryPath(repository), this.repositories.find(({ id: known }) => known === repository)?.gitDirectory]));
    // Only the folders the card showed are granted; a repository's own folders are granted through the repository.
    const listed = decision === "approveForSession" ? (approval.grantPaths ?? []).filter((path) => !previousGrants?.includes(path)) : [];
    const folders = listed.filter((path) => !repositoryFolders.has(path));
    if (folders.length) session.agent.grantedPaths = [...(previousGrants ?? []), ...folders];
    if (repositories.length) {
      task.projectIds = [...previousRepositories, ...repositories];
      if (stagedBases.length) session.agent.checkoutBases = [...(previousBases ?? []), ...stagedBases];
    }
    // Save a consumed request before handing it off, without claiming delivery.
    approval.status = "unconfirmed";
    const saved = this.persist();
    if (!saved) {
      session.agent.grantedHosts = previousHosts;
      session.agent.grantedPaths = previousGrants;
      task.projectIds = previousRepositories;
      session.agent.checkoutBases = previousBases;
      discardStaged();
    } else if (repositories.length) {
      this.git.adopt(session, staged);
    }
    const allowed = granting && saved && this.available && !this.storageFailed;
    // The Claude engine lets the rest of the running turn write the granted folders too.
    if (allowed && listed.length && this.engine === "claude") chosen = { ...chosen, writableRoots: listed };
    try {
      this.server!.reply(id, allowed || !granting ? chosen : responses.decline);
    } catch {
      this.publish(false);
      throw new Error(`Orchestra could not confirm that ${this.engineName} received this decision.`);
    }
    approval.status = !saved ? "expired" : allowed ? (decision === "approveForSession" ? "approved-for-session" : "approved")
      : granting ? "expired" : "declined";
    this.publish();
    if (granting && !allowed) {
      throw new Error("Orchestra could not approve this request. Ask the agent to request it again.");
    }
  }

  /** Other tasks running a turn in a repository this task works in. */
  private concurrentTasks(session: AgentSession) {
    const mine = session.agent.directTask?.projectIds ?? [];
    return [...this.sessions.values()].filter((other) => other !== session && other.run && this.isActive(other) &&
      other.agent.directTask?.projectIds.some((id) => mine.includes(id)));
  }

  private expireCommandApprovals(run?: Run) {
    for (const { message: request } of run?.commandApprovals?.values() ?? []) {
      if (request.commandApproval?.status === "pending") request.commandApproval.status = "expired";
    }
  }

  private async onRequest({ id, method, params }: Event & { id: Id }) {
    const session = params.threadId ? this.threadSessions.get(params.threadId) : undefined;
    const run = session?.run;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" ||
        method === "item/permissions/requestApproval") {
      this.receiveApproval(id, method, session, params);
      return;
    }
    if (method === "orchestra/repositoryInstructions") {
      // The Claude engine asks before a tool touches the workspace; the first touch of a repository adds its instructions.
      const task = session?.agent.nativeChild ? this.taskOf(session) : session;
      const paths = Array.isArray(params.paths) ? params.paths.filter((path: unknown): path is string => typeof path === "string") : [];
      const context = task?.agent.directTask && this.isActive(task)
        ? this.context.repositoryInstructions(task, typeof params.agentId === "string" ? params.agentId : "", paths) : undefined;
      this.server!.reply(id, context ? { context } : {});
      return;
    }
    if (method !== "item/tool/call") {
      this.server!.reject(id, "This request is not supported by the workspace.");
      return;
    }
    const reply = (success: boolean, text: string) => this.server!.reply(id, { success, contentItems: [{ type: "inputText", text }] });
    if (!session?.agent.directTask || !this.isActive(session) || !run?.turn || run.turn.id !== params.turnId || params.namespace != null) {
      reply(false, "This tool is unavailable for the current turn.");
      return;
    }
    try {
      if (params.tool === resolveQuestionTool.name) {
        this.resolveProductQuestion(session, params.arguments?.questionId);
        reply(true, "Question marked answered.");
        return;
      }
      if (params.tool === decisionTool.name) {
        const question = typeof params.arguments?.question === "string" ? params.arguments.question.trim() : "";
        if (!question || question.length > 4000) throw new Error("Provide a product question of up to 4,000 characters.");
        if ((session.toolVersion ?? 0) < questionResolutionToolVersion && question.startsWith(legacyQuestionResolutionPrefix)) {
          this.resolveProductQuestion(session, question.slice(legacyQuestionResolutionPrefix.length).trim());
          reply(true, "Question marked answered.");
          return;
        }
        const questionMessage: WorkspaceMessage = {
          ...message("system", `Product decision from ${session.agent.name}: ${question}`, "action"),
          productQuestion: { status: "pending" },
        };
        session.agent.messages.push(questionMessage);
        if (!this.persist()) {
          session.agent.messages.pop();
          this.publish(false);
          throw new Error("Orchestra could not save the product question.");
        }
        this.publish(false);
        reply(true, JSON.stringify({ questionId: questionMessage.id,
          message: "End this turn so the user can answer the question." }));
        return;
      }
      const result = session.agent.orchestrator && typeof params.tool === "string"
        ? await this.orchestrator.call(session, params.tool, params.arguments) : undefined;
      if (result !== undefined) {
        reply(true, result);
        return;
      }
      reply(false, "Unknown workspace tool.");
    } catch (error) {
      reply(false, errorText(error));
    }
  }

  private scheduleDemo(session: AgentSession, run: Run) {
    if (run.demoTimer) return;
    run.demoTimer = setTimeout(() => {
      if (this.closed || session.run !== run) return;
      session.agent.messages.push(message("assistant", "Demo received your message. This turn is complete."));
      this.finish(session, true);
    }, 900);
  }

  private seedDemo() {
    for (const task of demoTasks()) {
      const { agent } = this.createAgent(task.id, task.name, "worker", task.parentId);
      Object.assign(agent, task);
    }
  }
}
