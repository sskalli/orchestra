// The orchestrator chat's view of the workspace: it lists, reads, starts and messages the other sessions.
// Questions and approvals stay the user's; the orchestrator only reports them.
import { fromOrchestrator, listSessionsTool, messageSessionTool, readSessionTool, startSessionTool } from "./workspace-agent-tools.ts";
import { sessionActivity } from "./workspace-session-summary.ts";
import { shorten, type AgentSession } from "./workspace-session.ts";
import { needsUserInput } from "./workspace-status.ts";

/** What the orchestrator's tools need from the runtime. */
export type OrchestratorHost = {
  session(id: string): AgentSession | undefined;
  sessions(): Iterable<AgentSession>;
  isActive(session: AgentSession): boolean;
  /** The session and its subagents. */
  subtree(session: AgentSession): AgentSession[];
  createTask(name: string): Promise<string>;
  send(agentId: string, text: string): Promise<void>;
};

export class OrchestratorTools {
  /** What each orchestrator chat last read: orchestrator ID → session ID → message ID → text. */
  readonly reads = new Map<string, Map<string, Map<string, string>>>();
  private readonly host: OrchestratorHost;

  constructor(host: OrchestratorHost) {
    this.host = host;
  }

  /** The sessions the orchestrator can see and message: every other active task, without subagents. */
  private coordinated(id: unknown) {
    const session = typeof id === "string" ? this.host.session(id) : undefined;
    if (!session || !session.agent.directTask || session.agent.orchestrator || !this.host.isActive(session)) {
      throw new Error("No active session has that ID. Use list_sessions for the current IDs.");
    }
    return session;
  }

  /** Drops what orchestrator chats read from archived or deleted sessions, and what archived or deleted orchestrators read. */
  forget(sessions: AgentSession[]) {
    for (const { agent } of sessions) {
      this.reads.delete(agent.id);
      for (const reads of this.reads.values()) reads.delete(agent.id);
    }
  }

  /** An orchestrator whose conversation was rewound may have lost what it read, so its next reads start over. */
  forgetReadsOf(orchestratorId: string) {
    this.reads.delete(orchestratorId);
  }

  private summary(session: AgentSession) {
    const { agent } = session;
    const children = this.host.subtree(session).filter((entry) => entry !== session);
    const pending = agent.messages.filter(needsUserInput);
    const last = agent.messages.findLast(({ createdAt }) => createdAt)?.createdAt;
    return {
      sessionId: agent.id, name: agent.name, status: agent.status,
      activity: sessionActivity(agent).text,
      ...(pending.length ? { waitingForUser: pending.map((entry) => entry.commandApproval ? "approval" : "question") } : {}),
      ...(agent.queueDepth ? { queuedMessages: agent.queueDepth } : {}),
      subagents: children.length, workingSubagents: children.filter(({ agent: child }) => child.status === "working").length,
      writableRepositories: agent.directTask?.projectIds ?? [],
      ...(last ? { lastActivity: new Date(last).toISOString() } : {}),
    };
  }

  /** Runs one of the orchestrator's tools; undefined when the tool is not one of them. */
  async call(orchestrator: AgentSession, tool: string, args: Record<string, unknown> | undefined) {
    if (tool === listSessionsTool.name) {
      const sessions = [...this.host.sessions()].filter((entry) => entry.agent.directTask && !entry.agent.orchestrator && this.host.isActive(entry));
      return JSON.stringify({ sessions: sessions.map((entry) => this.summary(entry)) });
    }
    if (tool === readSessionTool.name) {
      const session = this.coordinated(args?.sessionId);
      const count = typeof args?.messages === "number" && Number.isInteger(args.messages) ? Math.max(1, Math.min(30, args.messages)) : 8;
      const visible = session.agent.messages.filter(({ text }) => text.trim());
      // Only what this orchestrator chat has not read: new messages, and ones that changed since, such as a reply that
      // was still streaming. Messages move (a queued message goes to the end when it starts), so each one is checked.
      const reads = this.reads.get(orchestrator.agent.id) ?? new Map<string, Map<string, string>>();
      this.reads.set(orchestrator.agent.id, reads);
      const seen = args?.all === true ? undefined : reads.get(session.agent.id);
      const unread = seen ? visible.filter(({ id, text }) => seen.get(id) !== text) : visible;
      const shown = unread.slice(-count);
      reads.set(session.agent.id, new Map(visible.map(({ id, text }) => [id, text])));
      const messages = shown.map((entry) => ({
        role: entry.role, text: shorten(entry.text.trim(), 1500),
        ...(entry.productQuestion?.status === "pending" ? { pendingQuestion: true } : {}),
        ...(entry.commandApproval?.status === "pending" ? { pendingApproval: true } : {}),
        ...(entry.state === "queued" || entry.state === "streaming" ? { [entry.state]: true } : {}),
        ...(entry.createdAt ? { at: new Date(entry.createdAt).toISOString() } : {}),
      }));
      return JSON.stringify({ ...this.summary(session), messages,
        ...(seen && !unread.length ? { note: "No new messages since your last read. Pass all to read the latest ones again." } : {}),
        ...(unread.length > shown.length ? { olderUnreadMessages: unread.length - shown.length } : {}) });
    }
    const text = typeof args?.message === "string" ? args.message.trim() : "";
    if (!text) throw new Error("Provide the message to send.");
    if (tool === startSessionTool.name) {
      const name = typeof args?.name === "string" ? args.name : "";
      const id = await this.host.createTask(name);
      await this.host.send(id, fromOrchestrator(text));
      return JSON.stringify({ sessionId: id, message: "Session started. It appears in the user's session list." });
    }
    if (tool === messageSessionTool.name) {
      const session = this.coordinated(args?.sessionId);
      const busy = Boolean(session.run);
      await this.host.send(session.agent.id, fromOrchestrator(text));
      return JSON.stringify({ sessionId: session.agent.id, delivered: busy ? "queued until its current turn ends" : "sent" });
    }
    return undefined;
  }
}
