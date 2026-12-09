import { agentAppearance } from "./workspace-agent-appearance.ts";
import type { AgentStatus, WorkspaceAgent, WorkspaceSnapshot } from "./workspace-runtime.ts";
import { needsUserInput, waitingText } from "./workspace-status.ts";

type UsageTotals = NonNullable<WorkspaceSnapshot["usage"]>["byAgent"][string];

export type SessionStatusFilter = "all" | "attention" | "working" | "idle" | "error";
export type SessionSort = "recent" | "status" | "name";
export type SessionListView = { filter: SessionStatusFilter; sort: SessionSort; query: string };

export const defaultSessionListView: SessionListView = { filter: "all", sort: "recent", query: "" };

export function readSessionListView(value: unknown): SessionListView {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? value as Partial<SessionListView> : {};
  return {
    filter: (["all", "attention", "working", "idle", "error"] as const).find((entry) => entry === saved.filter) ?? "all",
    sort: (["recent", "status", "name"] as const).find((entry) => entry === saved.sort) ?? "recent",
    query: typeof saved.query === "string" ? saved.query.slice(0, 200) : "",
  };
}

export const statusLabels: Record<AgentStatus, string> = {
  idle: "Idle", working: "Working", attention: "Needs attention", done: "Complete", error: "Failed", notice: "Update available",
};

/** Most urgent first, for sorting by status. */
const statusRank: Record<AgentStatus, number> = { attention: 0, error: 1, working: 2, notice: 3, idle: 4, done: 5 };

function filterGroup(status: AgentStatus): Exclude<SessionStatusFilter, "all"> {
  if (status === "attention") return "attention";
  if (status === "error") return "error";
  if (status === "working") return "working";
  return "idle";
}

function firstLine(text: string, limit = 160) {
  const line = text.trim().split("\n", 1)[0].replace(/^#+\s*/, "").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

/** What the session is doing now, or the last thing it said, from data the runtime already reports. */
export function sessionActivity(agent: WorkspaceAgent): { text: string; tone: "attention" | "error" | "working" | "muted" } {
  const pending = agent.messages.findLast(needsUserInput);
  if (pending?.commandApproval) {
    const approval = pending.commandApproval;
    return { tone: "attention", text: `Approval: ${firstLine(approval.summary ?? approval.command ?? approval.reason ?? "access request")}` };
  }
  if (pending) return { tone: "attention", text: `Question: ${firstLine(pending.text)}` };
  if (agent.unavailableReason) return { tone: "error", text: firstLine(agent.unavailableReason) };
  if (agent.status === "error") {
    const failure = agent.messages.findLast((message) => message.kind === "error" || message.state === "failed");
    return { tone: "error", text: firstLine(failure?.text ?? "Run failed") };
  }
  if (agent.reconnecting) return { tone: "working", text: firstLine(agent.reconnecting) };
  const waiting = waitingText(agent);
  if (waiting) return { tone: "working", text: waiting };
  if (agent.queuePaused && agent.queueDepth) return { tone: "attention", text: `${agent.queueDepth} queued · paused` };
  const reply = agent.messages.findLast((message) => message.role !== "user" && Boolean(message.text.trim()) &&
    message.state !== "failed" && message.state !== "cancelled");
  if (agent.status === "working") {
    const streaming = agent.messages.findLast((message) => message.state === "streaming" && message.text.trim());
    return { tone: "working", text: streaming ? firstLine(streaming.text) : agent.queueDepth ? `Working · ${agent.queueDepth} queued` : "Working…" };
  }
  if (reply) return { tone: "muted", text: firstLine(reply.text) };
  if (agent.goal) return { tone: "muted", text: firstLine(agent.goal) };
  const request = agent.messages.findLast((message) => message.role === "user");
  return { tone: "muted", text: request ? firstLine(request.text) : "No messages yet" };
}

export type SessionRow = {
  agent: WorkspaceAgent;
  name: string;
  roleLabel?: string;
  depth: number;
  children: SessionRow[];
  /** Subagents anywhere below this session, and how many of them are working. */
  subagents: number;
  workingSubagents: number;
  activity: ReturnType<typeof sessionActivity>;
  /** Tokens observed for this session and its subagents; `partial` when some turns were not measured. */
  tokens?: { total: number; partial: boolean };
  startedAt?: number;
  lastActivityAt?: number;
};

function messageTimes(agent: WorkspaceAgent) {
  const times = agent.messages.flatMap(({ createdAt }) => typeof createdAt === "number" ? [createdAt] : []);
  return times.length ? { first: Math.min(...times), last: Math.max(...times) } : undefined;
}

/**
 * Builds the session list: top-level sessions with their subagents nested below. The orchestrator and its
 * subagents live in their own panel and are left out, as are archived sessions.
 */
export function sessionRows(agents: WorkspaceAgent[], usage?: Record<string, UsageTotals>): SessionRow[] {
  const active = agents.filter((agent) => !agent.archivedAt);
  const byParent = new Map<string, WorkspaceAgent[]>();
  const ids = new Set(active.map(({ id }) => id));
  for (const agent of active) {
    if (agent.parentId && ids.has(agent.parentId)) byParent.set(agent.parentId, [...byParent.get(agent.parentId) ?? [], agent]);
  }
  const build = (agent: WorkspaceAgent, depth: number, seen: Set<string>): SessionRow => {
    seen.add(agent.id);
    const children = (byParent.get(agent.id) ?? []).filter(({ id }) => !seen.has(id))
      .map((child) => build(child, depth + 1, seen));
    const own = usage?.[agent.id];
    const childTokens = children.flatMap(({ tokens }) => tokens ? [tokens] : []);
    const total = (own?.tokens?.totalTokens ?? 0) + childTokens.reduce((sum, { total }) => sum + total, 0);
    const measured = Boolean(own?.tokens) || childTokens.length > 0;
    const partial = Boolean(own && (own.partialTurns > 0 || own.unknownTurns > 0)) || childTokens.some(({ partial }) => partial);
    const times = [messageTimes(agent), ...children.map(({ startedAt, lastActivityAt }) =>
      startedAt !== undefined && lastActivityAt !== undefined ? { first: startedAt, last: lastActivityAt } : undefined)]
      .filter((entry): entry is { first: number; last: number } => Boolean(entry));
    const appearance = agentAppearance(agent);
    return {
      agent, name: appearance.displayName, roleLabel: appearance.roleLabel, depth, children,
      subagents: children.reduce((sum, child) => sum + 1 + child.subagents, 0),
      workingSubagents: children.reduce((sum, child) => sum + (child.agent.status === "working" ? 1 : 0) + child.workingSubagents, 0),
      activity: sessionActivity(agent),
      tokens: measured ? { total, partial } : undefined,
      startedAt: times.length ? Math.min(...times.map(({ first }) => first)) : undefined,
      lastActivityAt: times.length ? Math.max(...times.map(({ last }) => last)) : undefined,
    };
  };
  return active.filter((agent) => !agent.parentId || !ids.has(agent.parentId))
    .filter((agent) => !agent.orchestrator)
    .map((agent) => build(agent, 0, new Set()));
}

function matches(row: SessionRow, view: SessionListView): boolean {
  const query = view.query.trim().toLowerCase();
  const statusOk = view.filter === "all" || filterGroup(row.agent.status) === view.filter;
  const queryOk = !query || [row.name, row.roleLabel ?? "", row.activity.text].some((text) => text.toLowerCase().includes(query));
  return statusOk && queryOk;
}

/**
 * Applies the status filter, search and sort. A session is kept when it or one of its subagents matches, with all of
 * its subagents, so its subagent count and list agree.
 */
export function visibleSessionRows(rows: SessionRow[], view: SessionListView): SessionRow[] {
  const shown = (row: SessionRow): boolean => matches(row, view) || row.children.some(shown);
  const keep = (row: SessionRow): SessionRow | undefined => shown(row) ? row : undefined;
  const compare = (left: SessionRow, right: SessionRow) => {
    if (view.sort === "name") return left.name.localeCompare(right.name);
    if (view.sort === "status") {
      const rank = statusRank[left.agent.status] - statusRank[right.agent.status];
      if (rank) return rank;
    }
    return (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0);
  };
  return rows.flatMap((row) => keep(row) ?? []).sort(compare);
}

/** Counts top-level sessions per filter group, for the filter chips. */
export function statusCounts(rows: SessionRow[]): Record<SessionStatusFilter, number> {
  const counts: Record<SessionStatusFilter, number> = { all: rows.length, attention: 0, working: 0, idle: 0, error: 0 };
  for (const row of rows) counts[filterGroup(row.agent.status)]++;
  return counts;
}

const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export function formatTokenCount(total: number) {
  return compactNumber.format(total).toLowerCase();
}

/** "now", "4m", "3h", "2d", then a short date. */
export function relativeTime(time: number, now: number) {
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
