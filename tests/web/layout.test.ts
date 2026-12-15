import assert from "node:assert/strict";
import { test } from "node:test";
import { clampPanelWidth, collapse, defaultLayout, emphasize, panelColumn, panelSizes, readLayout, readPanelWidths, resizeTarget } from "../../src/web/state/layout.ts";
import { readSessionListView, relativeTime, sessionActivity, sessionRows, visibleSessionRows } from "../../src/shared/session-summary.ts";
import type { WorkspaceAgent } from "../../src/shared/types.ts";

const desktop = { narrow: false, wide: false };

test("panel emphasis gives overview, conversation and orchestrator modes, with focus and narrow screens", () => {
  assert.deepEqual(panelSizes(defaultLayout, desktop), { orchestrator: "compact", sessions: "dominant", conversation: "rail" },
    "the overview leads with the session list");
  const conversation = emphasize(defaultLayout, "conversation");
  assert.deepEqual(panelSizes(conversation, desktop), { orchestrator: "rail", sessions: "compact", conversation: "dominant" });
  assert.equal(panelSizes(conversation, { narrow: false, wide: true }).orchestrator, "compact",
    "a wide window keeps the orchestrator open beside the conversation");
  assert.deepEqual(panelSizes(emphasize(defaultLayout, "orchestrator"), desktop),
    { orchestrator: "dominant", sessions: "compact", conversation: "rail" });
  assert.deepEqual(panelSizes(emphasize(defaultLayout, "sessions", true), desktop),
    { orchestrator: "rail", sessions: "full", conversation: "rail" }, "any panel can take most of the screen");
  assert.deepEqual(panelSizes(conversation, { narrow: true, wide: false }),
    { orchestrator: "hidden", sessions: "hidden", conversation: "full" }, "narrow screens show one panel");
});

test("collapsing keeps one panel leading and survives a mode change", () => {
  const folded = collapse(defaultLayout, "orchestrator", false);
  assert.equal(panelSizes(folded, desktop).orchestrator, "rail");
  assert.equal(panelSizes(emphasize(folded, "conversation"), { narrow: false, wide: true }).orchestrator, "rail",
    "a panel the user folded stays folded when another panel leads");
  assert.equal(panelSizes(emphasize(folded, "orchestrator"), desktop).orchestrator, "dominant", "expanding unfolds it");

  const leaderFolded = collapse(defaultLayout, "sessions", true);
  assert.equal(leaderFolded.emphasis, "conversation", "folding the leading list hands over to an open conversation");
  assert.equal(collapse(defaultLayout, "sessions", false).emphasis, "orchestrator");
  assert.equal(collapse(emphasize(defaultLayout, "conversation", true), "conversation", true).emphasis, "sessions");
  assert.equal(collapse(emphasize(defaultLayout, "conversation", true), "conversation", true).focused, false);
});

test("saved layouts and list views are validated", () => {
  assert.deepEqual(readLayout(null), defaultLayout);
  assert.deepEqual(readLayout({ emphasis: "nowhere", focused: "yes", collapsed: { sessions: true } }), defaultLayout,
    "the leading panel is never stored as collapsed");
  assert.deepEqual(readLayout({ emphasis: "orchestrator", focused: true, collapsed: { orchestrator: true, conversation: true } }),
    { emphasis: "orchestrator", focused: true, collapsed: { orchestrator: false, sessions: false, conversation: true } });
  assert.deepEqual(readSessionListView({ filter: "error", sort: "bogus", query: 3 }), { filter: "error", sort: "recent", query: "" });
});

function agent(fields: Partial<WorkspaceAgent> & Pick<WorkspaceAgent, "id">): WorkspaceAgent {
  return { name: fields.id, role: "worker", status: "idle", messages: [], queueDepth: 0, canSteer: false, ...fields };
}

test("session rows use existing data: activity, subagents, tokens and times", () => {
  const agents = [
    agent({ id: "orchestrator", orchestrator: true, directTask: { projectIds: [] } }),
    agent({ id: "orchestrator-child", parentId: "orchestrator", nativeChild: true }),
    agent({ id: "task", name: "Task", status: "working", directTask: { projectIds: ["api"] }, grantedPaths: ["/tmp/x"],
      taskWorktrees: [{ projectId: "api", path: "/w", base: "abc", branch: "fix" }],
      messages: [{ id: "m1", role: "user", text: "Fix it", createdAt: 1000 }, { id: "m2", role: "assistant", text: "Looking\nmore", state: "streaming", createdAt: 2000 }] }),
    agent({ id: "child", parentId: "task", nativeChild: true, duty: "reviewer", status: "working",
      messages: [{ id: "c1", role: "assistant", text: "Reviewing", createdAt: 5000 }] }),
    agent({ id: "old", archivedAt: 1, directTask: { projectIds: [] } }),
    agent({ id: "asks", status: "attention", directTask: { projectIds: [] }, messages: [
      { id: "q", role: "system", kind: "action", text: "Terse or detailed?", productQuestion: { status: "pending" }, createdAt: 3000 }] }),
  ];
  const usage = {
    task: { tokens: { totalTokens: 1200 }, observedTurns: 1, partialTurns: 0, unknownTurns: 0 },
    child: { tokens: { totalTokens: 300 }, observedTurns: 0, partialTurns: 1, unknownTurns: 0 },
  } as never;
  const rows = sessionRows(agents, usage);
  assert.deepEqual(rows.map(({ agent }) => agent.id), ["task", "asks"], "the orchestrator, its subagents and archived sessions are left out");
  const [task, asks] = rows;
  assert.equal(task.subagents, 1);
  assert.equal(task.workingSubagents, 1);
  assert.deepEqual(task.tokens, { total: 1500, partial: true }, "tokens include subagents and say when some turns were not measured");
  assert.deepEqual([task.startedAt, task.lastActivityAt], [1000, 5000]);
  assert.deepEqual(task.activity, { tone: "working", text: "Looking" });
  assert.equal(task.children[0].roleLabel, "Reviewer");
  assert.deepEqual(asks.activity, { tone: "attention", text: "Question: Terse or detailed?" });
  assert.equal(asks.tokens, undefined, "no usage is shown as unknown, not zero");

  assert.deepEqual(visibleSessionRows(rows, { filter: "attention", sort: "recent", query: "" }).map(({ agent }) => agent.id), ["asks"]);
  assert.deepEqual(visibleSessionRows(rows, { filter: "all", sort: "status", query: "" }).map(({ agent }) => agent.id), ["asks", "task"]);
  const found = visibleSessionRows(rows, { filter: "all", sort: "recent", query: "reviewer" });
  assert.deepEqual(found.map(({ agent }) => agent.id), ["task"], "a session stays listed when one of its subagents matches");
  assert.deepEqual(found[0].children.map(({ agent }) => agent.id), ["child"]);
  assert.equal(found[0], task, "a listed session keeps all its subagents, so its count and its list agree");
});

test("activity names approvals, failures and waiting, and times read briefly", () => {
  assert.deepEqual(sessionActivity(agent({ id: "a", messages: [{ id: "x", role: "system", text: "Approve?",
    commandApproval: { status: "pending", command: "npm publish" } }] })), { tone: "attention", text: "Approval: npm publish" });
  assert.deepEqual(sessionActivity(agent({ id: "b", status: "error", messages: [{ id: "e", role: "system", kind: "error", text: "Timed out" }] })),
    { tone: "error", text: "Timed out" });
  assert.deepEqual(sessionActivity(agent({ id: "c", status: "working", awaitingSubagents: 2 })), { tone: "working", text: "Waiting for 2 subagents" });
  assert.deepEqual(sessionActivity(agent({ id: "d" })), { tone: "muted", text: "No messages yet" });
  assert.equal(relativeTime(0, 10_000), "now");
  assert.equal(relativeTime(0, 5 * 60_000), "5m");
  assert.equal(relativeTime(0, 3 * 3_600_000), "3h");
  assert.equal(relativeTime(0, 2 * 86_400_000), "2d");
});

test("dividers resize the compact panel beside them and keep room for the leading panel", () => {
  const overview = panelSizes(defaultLayout, desktop);
  assert.deepEqual(resizeTarget(overview, "orchestrator", "sessions"), { id: "orchestrator", sign: 1 });
  assert.equal(resizeTarget(overview, "sessions", "conversation"), undefined, "a rail has nothing to resize");
  const orchestrator = panelSizes(emphasize(defaultLayout, "orchestrator"), desktop);
  assert.deepEqual(resizeTarget(orchestrator, "orchestrator", "sessions"), { id: "sessions", sign: -1 },
    "dragging the divider left grows the compact list on its right");
  const conversation = panelSizes(emphasize(defaultLayout, "conversation"), { narrow: false, wide: true });
  assert.deepEqual(resizeTarget(conversation, "orchestrator", "sessions"), { id: "orchestrator", sign: 1 });
  assert.deepEqual(resizeTarget(conversation, "sessions", "conversation"), { id: "sessions", sign: 1 });
  const focused = panelSizes(emphasize(defaultLayout, "sessions", true), desktop);
  assert.equal(resizeTarget(focused, "orchestrator", "sessions"), undefined);
  assert.equal(resizeTarget(panelSizes(defaultLayout, { narrow: true, wide: false }), "orchestrator", "sessions"), undefined);

  assert.equal(clampPanelWidth(100, 300, 900), 240, "panels keep a minimum width");
  assert.equal(clampPanelWidth(2000, 300, 900), 840, "the leading panel keeps 360px");
  assert.equal(clampPanelWidth(420.4, 300, 900), 420);
  assert.deepEqual(readPanelWidths({ orchestrator: 380, sessions: "wide", conversation: 10, other: 500 }), { orchestrator: 380 });
  assert.equal(panelColumn("orchestrator", "compact"), "min(var(--panel-width-orchestrator, var(--panel-compact-chat)), 60vw)");
  assert.equal(panelColumn("sessions", "dominant"), "minmax(0, 1fr)");
});
