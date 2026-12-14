import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ClaudeAppServer } from "../../src/server/engines/claude-engine.ts";
import { WorkspaceRuntime } from "../../src/server/runtime/runtime.ts";
import { workspaceStore } from "../../src/server/storage/store.ts";

type Io = { options: any; nextUser: () => Promise<any>; interrupted: () => boolean; flagSettings: any[] };
type Script = (io: Io) => AsyncGenerator<any>;

/** Stands in for the Agent SDK query(): each turn runs the next script against the streamed prompt. */
function fakeClaude(scripts: Script[]) {
  const turns: Io[] = [];
  const query = ({ prompt, options }: { prompt: AsyncIterable<any>; options?: any }) => {
    const iterator = prompt[Symbol.asyncIterator]();
    let interrupted = false;
    const io: Io = { options, nextUser: async () => (await iterator.next()).value, interrupted: () => interrupted, flagSettings: [] };
    turns.push(io);
    const script = scripts.shift();
    if (!script) throw new Error("No scripted Claude turn left.");
    return Object.assign(script(io), { interrupt: async () => { interrupted = true; },
      applyFlagSettings: async (settings: any) => { io.flagSettings.push(settings); } }) as any;
  };
  return { query, turns };
}

const reply = (id: string, text: string) => [
  { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id } } },
  { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
  { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
  { type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }] } },
];
const result = (answered: string[], usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 }) =>
  ({ type: "result", subtype: "success", is_error: false, usage, user_message_uuids: answered });

async function until<T>(read: () => T | undefined | false, label: string) {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function claudeWorkspace(t: TestContext, scripts: Script[],
  serverOptions: ConstructorParameters<typeof ClaudeAppServer>[2] = {}, repository = false) {
  const root = mkdtempSync(join(tmpdir(), "orchestra-claude-"));
  // A repository task needs a configured Git repository; its remote's host is allowed without asking.
  if (repository) {
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", "git@git.example.org:team/app.git"]);
  }
  const fake = fakeClaude(scripts);
  const store = workspaceStore(root, join(root, "state"), "engine:claude");
  let server!: ClaudeAppServer;
  const runtime = new WorkspaceRuntime({ cwd: root, engine: "claude", store,
    ...(repository ? { projects: [{ id: "app", path: root }] } : {}),
    createServer: () => (server = new ClaudeAppServer(store.claudeJournalPath, fake.query as any, serverOptions)) });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  await runtime.start();
  const agent = (id: string) => runtime.snapshot().agents.find((entry) => entry.id === id)!;
  return { root, runtime, fake, store, agent, server: () => server };
}

test("Claude turns stream replies, report usage, and resume the same Claude session", async (t) => {
  const { runtime, fake, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      assert.match(first.message.content, /Hello/);
      yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
      yield* reply("m1", "Hi there");
      yield result([first.uuid]);
    },
    async function* (io) {
      const next = await io.nextUser();
      yield* reply("m2", "Again");
      yield result([next.uuid]);
    },
  ]);
  assert.equal(runtime.snapshot().provider.name, "claude");
  assert.equal(runtime.snapshot().provider.state, "ready");
  const agentId = String(await runtime.command({ type: "createTask", name: "Chat" }));
  await runtime.command({ type: "send", agentId, text: "Hello" });
  await until(() => agent(agentId).status === "done", "the first turn");
  assert.deepEqual(agent(agentId).messages.filter(({ role }) => role === "assistant").map(({ text }) => text), ["Hi there"]);
  const [firstTurn] = fake.turns;
  assert.equal(typeof firstTurn.options.sessionId, "string");
  assert.equal(firstTurn.options.resume, undefined);
  assert.equal(firstTurn.options.permissionMode, "default");
  assert.equal(firstTurn.options.env.ANTHROPIC_API_KEY, undefined);
  assert.match(firstTurn.options.systemPrompt.append, /Work directly with the user/);
  assert.equal(runtime.snapshot().usage?.total.tokens?.inputTokens, 13);
  assert.equal(runtime.snapshot().usage?.total.tokens?.cachedInputTokens, 2);

  await runtime.command({ type: "send", agentId, text: "And again" });
  await until(() => agent(agentId).messages.some(({ text }) => text === "Again") && agent(agentId).status === "done", "the second turn");
  assert.equal(fake.turns[1].options.resume, firstTurn.options.sessionId);
  assert.equal(fake.turns[1].options.sessionId, undefined);
});

test("editing a sent message resumes Claude at the session entry before its prompt", async (t) => {
  // Stands in for the saved Claude Code session: each prompt followed by the reply it got.
  const session: { uuid: string }[] = [];
  const answer = (text: string): Script => async function* (io) {
    const prompt = await io.nextUser();
    session.push({ uuid: prompt.uuid }, { uuid: `reply-${prompt.uuid}` });
    yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
    yield* reply(`m-${prompt.uuid}`, text);
    yield result([prompt.uuid]);
  };
  const { runtime, fake, agent } = await claudeWorkspace(t,
    [answer("One"), answer("Two"), answer("Two again"), answer("After"), answer("Fresh")],
    { sessionMessages: async () => session });
  const agentId = String(await runtime.command({ type: "createTask", name: "Edits" }));
  const done = (count: number) => until(() => agent(agentId).status === "done" && fake.turns.length === count &&
    agent(agentId).messages.filter(({ role }) => role === "assistant").length, `turn ${count}`);
  await runtime.command({ type: "send", agentId, text: "First" });
  await done(1);
  await runtime.command({ type: "send", agentId, text: "Second" });
  await done(2);
  const threadId = fake.turns[0].options.sessionId;
  const second = agent(agentId).messages.find(({ text }) => text === "Second")!;
  assert.equal(second.turnId, session[2].uuid, "a Claude turn is named after its prompt's session UUID");

  await runtime.command({ type: "editMessage", agentId, messageId: second.id, text: "Second, edited" });
  await done(3);
  assert.equal(fake.turns[2].options.resume, threadId);
  assert.equal(fake.turns[2].options.resumeSessionAt, session[1].uuid, "the next query drops the edited prompt and what followed");
  assert.deepEqual(agent(agentId).messages.map(({ text }) => text), ["First", "One", "Second, edited", "Two again"]);

  await runtime.command({ type: "send", agentId, text: "Later" });
  await done(4);
  assert.equal(fake.turns[3].options.resume, threadId);
  assert.equal(fake.turns[3].options.resumeSessionAt, undefined, "later queries resume the session normally");

  const first = agent(agentId).messages.find(({ text }) => text === "First")!;
  await runtime.command({ type: "editMessage", agentId, messageId: first.id, text: "Start over" });
  await done(5);
  assert.equal(fake.turns[4].options.resume, undefined);
  assert.equal(typeof fake.turns[4].options.sessionId, "string");
  assert.notEqual(fake.turns[4].options.sessionId, threadId, "rewinding to the first prompt opens a new Claude Code session");
  assert.deepEqual(agent(agentId).messages.map(({ text }) => text), ["Start over", "Fresh"]);
});

test("Claude permission prompts become approval cards and return the user's decision", async (t) => {
  let bashDecision: any;
  let writeDecision: any;
  let subagentDecision: any;
  let sandboxedDecision: any;
  const rule = { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow" };
  // Claude Code usually suggests saving rules to the repo's local settings or switching mode; neither may outlast the task.
  const suggestions = [{ ...rule, destination: "localSettings" }, { type: "setMode", mode: "acceptEdits", destination: "session" }];
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      const signal = new AbortController().signal;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-9", description: "Clean the build", subagent_type: "general-purpose" };
      // A command that stays in the sandbox runs without a card, even in a task that may write nowhere yet.
      sandboxedDecision = await io.options.canUseTool("Bash", { command: "sleep 5; echo done" }, { signal });
      bashDecision = await io.options.canUseTool("Bash", { command: "npm test", description: "Run the tests", dangerouslyDisableSandbox: true },
        { signal, suggestions });
      writeDecision = await io.options.canUseTool("Write", { file_path: "/elsewhere/notes.md", content: "x" },
        { signal, blockedPath: "/elsewhere/notes.md" });
      subagentDecision = await io.options.canUseTool("Bash", { command: "rm -rf build", dangerouslyDisableSandbox: true }, { signal, agentID: "agent-1" });
      const edits = io.options.hooks.PreToolUse.find(({ matcher }: { matcher: string }) => matcher.includes("Write") && !matcher.includes("Read"));
      assert.deepEqual(edits.matcher.split("|").sort(), ["Edit", "MultiEdit", "NotebookEdit", "Write"]);
      const hook = await edits.hooks[0]({}, "tool-1", { signal });
      assert.equal(hook.hookSpecificOutput.permissionDecision, "ask");
      assert.equal(io.options.sandbox.autoAllowBashIfSandboxed, true, "sandboxed commands run without asking from the first turn");
      assert.deepEqual(io.options.additionalDirectories, [], "a task that may write nowhere gets no repository to write");
      yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-9", status: "completed", summary: "Done" };
      yield result([first.uuid]);
    },
  ]);
  const agentId = String(await runtime.command({ type: "createTask", name: "Tests" }));
  await runtime.command({ type: "send", agentId, text: "Run the tests" });
  const approvals = () => agent(agentId).messages.filter(({ commandApproval }) => commandApproval?.status === "pending");
  const command = await until(() => approvals()[0], "the command approval");
  assert.equal(command.text, "Permission requested to run a command outside the sandbox.");
  assert.equal(command.commandApproval?.command, "npm test");
  assert.match(command.commandApproval?.reason ?? "", /^The agent asked to run this command without the sandbox\./);
  assert.match(command.commandApproval?.reason ?? "", /lets later commands write the repository this one runs in, inside the sandbox\.$/);
  assert.match(command.commandApproval?.reason ?? "", /describes it as “Run the tests”/);
  assert.deepEqual(command.commandApproval?.choices, ["approve", "approveForSession", "decline"]);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: command.id, decision: "approveForSession" });
  const file = await until(() => approvals()[0], "the file approval");
  assert.equal(file.commandApproval?.kind, "fileChange");
  assert.deepEqual(file.commandApproval?.files, ["/elsewhere/notes.md"]);
  assert.match(file.commandApproval?.reason ?? "", /outside this task's folders/);
  assert.deepEqual(file.commandApproval?.choices, ["approve", "approveForSession", "decline"]);
  assert.deepEqual(file.commandApproval?.grantPaths, ["/elsewhere"], "a folder outside the workspace can be allowed for the task");
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: file.id, decision: "decline" });
  // A background agent's request reaches the task's card instead of being refused outright.
  const forwarded = await until(() => approvals()[0], "the subagent's approval");
  assert.equal(forwarded.commandApproval?.requestedBy, "Clean the build");
  assert.match(forwarded.commandApproval?.reason ?? "", /^Asked by the background agent “Clean the build”\./);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: forwarded.id, decision: "decline" });
  await until(() => agent(agentId).status === "done", "the turn");
  assert.deepEqual(sandboxedDecision, { behavior: "allow", updatedInput: { command: "sleep 5; echo done" } });
  assert.deepEqual(bashDecision, { behavior: "allow", updatedInput: { command: "npm test", description: "Run the tests", dangerouslyDisableSandbox: true },
    updatedPermissions: [{ ...rule, destination: "session" }] });
  assert.equal(writeDecision.behavior, "deny");
  assert.deepEqual(subagentDecision, { behavior: "deny", message: "The user declined this request." });
  assert.equal(agent(agentId).messages.filter(({ commandApproval }) => commandApproval).length, 3);
});

test("a repository task runs sandboxed commands without asking and explains what it does ask", async (t) => {
  const decisions: any[] = [];
  let options: any;
  const { runtime, agent, root } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      options = io.options;
      const signal = new AbortController().signal;
      // Commands Claude Code cannot analyse still run when they stay in the sandbox.
      decisions.push(await io.options.canUseTool("Bash", { command: "for b in a b; do git log $b; done" },
        { signal, toolUseID: "t1", decisionReason: "A variable in this command can't be checked before it runs" }));
      decisions.push(await io.options.canUseTool("Bash", { command: "python3 - <<'EOF'\nprint(1)\nEOF" },
        { signal, toolUseID: "t2", agentID: "worker", decisionReason: "Contains brace with quote character (expansion obfuscation)" }));
      // The folder a command runs in comes from Claude Code's hook, not the task's starting folder.
      const record = io.options.hooks.PreToolUse.find(({ matcher }: { matcher: string }) => matcher === "Bash").hooks[0];
      await record({ cwd: join(root, ".worktrees", "feature") }, "t3", { signal });
      decisions.push(await io.options.canUseTool("Bash", { command: "npx prisma generate", dangerouslyDisableSandbox: true,
        description: "Generate the client" }, { signal, toolUseID: "t3" }));
      decisions.push(await io.options.canUseTool("SandboxNetworkAccess", { host: "www.example.com" }, { signal, toolUseID: "t4" }));
      // A finished command makes Orchestra look for Git activity during the turn.
      await io.options.hooks.PostToolUse[0].hooks[0]({}, "t1", { signal });
      yield result([first.uuid]);
    },
  ], {}, true);
  const agentId = String(await runtime.command({ type: "createTask", name: "Repo work" }));
  // The user already allowed this task to write the repository.
  (runtime as any).sessions.get(agentId).agent.directTask.projectIds = ["app"];
  await runtime.command({ type: "send", agentId, text: "Do the work" });
  const approvals = () => agent(agentId).messages.filter(({ commandApproval }) => commandApproval?.status === "pending");
  const outside = await until(() => approvals()[0], "the unsandboxed command");
  assert.equal(outside.text, "Permission requested to run a command outside the sandbox.");
  assert.equal(outside.commandApproval?.cwd, join(root, ".worktrees", "feature"));
  assert.match(outside.commandApproval?.reason ?? "", /without the sandbox/);
  assert.match(outside.commandApproval?.reason ?? "", /“Generate the client”/);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: outside.id, decision: "decline" });
  const network = await until(() => approvals()[0], "the network request");
  assert.equal(network.text, "Permission requested to connect to www.example.com.");
  assert.equal(network.commandApproval?.network, "www.example.com");
  assert.equal(network.commandApproval?.command, "Connect to www.example.com");
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: network.id, decision: "approve" });
  await until(() => agent(agentId).status === "done", "the turn");
  assert.deepEqual(decisions.map(({ behavior }) => behavior), ["allow", "allow", "deny", "allow"]);
  assert.equal(options.permissionMode, "acceptEdits");
  assert.equal(options.sandbox.autoAllowBashIfSandboxed, true);
  assert.deepEqual(options.sandbox.network.allowedDomains, [], "write access does not open the network: every host asks");
  assert.ok(Array.isArray(options.sandbox.filesystem.allowWrite), "tool caches are writable in repository tasks");
  assert.equal(agent(agentId).messages.filter(({ commandApproval }) => commandApproval).length, 2);
});

test("the first write to a Claude task's repository asks once, then the task writes it freely", async (t) => {
  const decisions: any[] = [];
  const turns: any[] = [];
  let root = "";
  let flagSettings: any[] = [];
  const { runtime, agent, root: workspace } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      turns.push(io.options);
      flagSettings = io.flagSettings;
      const signal = new AbortController().signal;
      assert.ok(!io.options.additionalDirectories.includes(root),
        "workspace folders are not working directories, where Claude Code would accept edits and sandboxed writes");
      assert.notEqual(io.options.cwd, root, "the task runs in its own folder");
      assert.equal(io.options.permissionMode, "default");
      decisions.push(await io.options.canUseTool("Edit", { file_path: join(root, "src", "app.ts"), old_string: "a", new_string: "b" },
        { signal, toolUseID: "e1" }));
      // The rest of the turn writes the repository and runs sandboxed commands without asking.
      decisions.push(await io.options.canUseTool("Write", { file_path: join(root, "docs", "notes.md"), content: "x" }, { signal, toolUseID: "e2" }));
      decisions.push(await io.options.canUseTool("Bash", { command: "git switch -c feature" }, { signal, toolUseID: "b1" }));
      yield result([first.uuid]);
    },
    async function* (io) {
      const next = await io.nextUser();
      turns.push(io.options);
      yield result([next.uuid]);
    },
  ], {}, true);
  root = workspace;
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-q", "--allow-empty", "-m", "Baseline"]);
  const agentId = String(await runtime.command({ type: "createTask", name: "First write" }));
  await runtime.command({ type: "send", agentId, text: "Fix the bug" });
  const pending = () => agent(agentId).messages.filter(({ commandApproval }) => commandApproval?.status === "pending");
  const card = await until(() => pending()[0], "the first write");
  assert.equal(card.commandApproval?.kind, "fileChange");
  assert.deepEqual(card.commandApproval?.grantPaths, [root], "Allow for this task grants the whole repository");
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: card.id, decision: "approveForSession" });
  await until(() => agent(agentId).status === "done", "the first turn");
  assert.deepEqual(decisions.map(({ behavior }) => behavior), ["allow", "allow", "allow"]);
  assert.deepEqual(decisions[0].updatedPermissions, [
    { type: "addRules", rules: [{ toolName: "Edit", ruleContent: `/${root}/**` }], behavior: "allow", destination: "session" },
    { type: "addDirectories", directories: [root], destination: "session" },
  ], "Claude Code lets its file tools write the repository for the rest of the session");
  assert.equal(flagSettings.length, 1, "the grant widens the running sandbox once");
  assert.deepEqual(flagSettings[0].sandbox.filesystem.allowWrite, [...turns[0].sandbox.filesystem.allowWrite, root],
    "sandboxed commands in the same turn can write the repository, next to the tool caches");
  assert.equal(flagSettings[0].sandbox.enabled, true, "the rest of the sandbox stays as the turn started");
  assert.deepEqual(flagSettings[0].sandbox.network, turns[0].sandbox.network, "the grant does not open the network");
  assert.equal(agent(agentId).messages.filter(({ commandApproval }) => commandApproval).length, 1, "only the first write asked");
  assert.deepEqual(agent(agentId).directTask?.projectIds, ["app"]);
  assert.equal(agent(agentId).checkoutBases?.length, 1, "the repository was snapshotted before its first write");

  await runtime.command({ type: "send", agentId, text: "Continue" });
  await until(() => turns.length === 2 && agent(agentId).status === "done", "the second turn");
  assert.equal(turns[1].permissionMode, "acceptEdits", "later turns start with the repository writable");
  assert.equal(turns[1].sandbox.autoAllowBashIfSandboxed, true);
  assert.deepEqual(turns[1].sandbox.network.allowedDomains, [], "the repository's remote still asks, separately from writing");
  assert.equal(turns[1].cwd, turns[0].cwd, "the working folder stays the same, so the Claude session resumes");
});

test("a host allowed for a Claude task stays reachable in later turns, without write access", async (t) => {
  const decisions: any[] = [];
  const turns: any[] = [];
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      turns.push(io.options);
      const signal = new AbortController().signal;
      decisions.push(await io.options.canUseTool("SandboxNetworkAccess", { host: "registry.npmjs.org" }, { signal, toolUseID: "n1" }));
      decisions.push(await io.options.canUseTool("WebFetch", { url: "https://docs.example.com/guide", prompt: "Read" }, { signal, toolUseID: "f1" }));
      yield result([first.uuid]);
    },
    async function* (io) {
      const next = await io.nextUser();
      turns.push(io.options);
      yield result([next.uuid]);
    },
  ], {}, true);
  const agentId = String(await runtime.command({ type: "createTask", name: "Look it up" }));
  await runtime.command({ type: "send", agentId, text: "Check the package" });
  const pending = () => agent(agentId).messages.filter(({ commandApproval }) => commandApproval?.status === "pending");
  const network = await until(() => pending()[0], "the network request");
  assert.equal(network.commandApproval?.network, "registry.npmjs.org");
  assert.ok(network.commandApproval?.choices?.includes("approveForSession"), "a host can be allowed for the task");
  assert.equal(network.commandApproval?.grantPaths, undefined, "allowing a host grants no folder");
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: network.id, decision: "approveForSession" });
  const fetch = await until(() => pending()[0], "the fetch");
  assert.equal(fetch.commandApproval?.network, "docs.example.com");
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: fetch.id, decision: "approveForSession" });
  await until(() => agent(agentId).status === "done", "the first turn");
  assert.deepEqual(decisions.map(({ behavior }) => behavior), ["allow", "allow"]);
  assert.deepEqual(agent(agentId).grantedHosts, ["registry.npmjs.org", "docs.example.com"]);
  assert.deepEqual(agent(agentId).directTask?.projectIds, [], "the task still writes nowhere");
  assert.deepEqual(turns[0].sandbox.network.allowedDomains, []);

  await runtime.command({ type: "send", agentId, text: "Again" });
  await until(() => turns.length === 2 && agent(agentId).status === "done", "the second turn");
  assert.deepEqual(turns[1].sandbox.network.allowedDomains, ["registry.npmjs.org", "docs.example.com"]);
  assert.ok(turns[1].allowedTools.includes("WebFetch(domain:docs.example.com)"), "later fetches from the host skip asking");
  assert.equal(turns[1].permissionMode, "default", "network access does not make the task writable");
});

test("a Claude agent gets a repository's instructions the first time a tool works in it", async (t) => {
  const contexts: (string | undefined)[] = [];
  let root = "";
  const { runtime, agent, root: workspace } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      const signal = new AbortController().signal;
      const hook = io.options.hooks.PreToolUse.find(({ matcher }: { matcher: string }) => matcher.includes("Read")).hooks[0];
      const use = async (tool_name: string, tool_input: object, agent_id?: string) => (await hook({ hook_event_name: "PreToolUse",
        tool_name, tool_input, cwd: io.options.cwd, ...(agent_id ? { agent_id } : {}) }, "tool", { signal })).hookSpecificOutput?.additionalContext;
      contexts.push(await use("Grep", { pattern: "x" }));
      contexts.push(await use("Bash", { command: `cd ${root} && npm test` }));
      contexts.push(await use("Read", { file_path: join(root, "src", "a.ts") }));
      contexts.push(await use("Read", { file_path: join(root, "src", "a.ts") }, "agent-1"));
      yield result([first.uuid]);
    },
  ], {}, true);
  root = workspace;
  writeFileSync(join(root, "CLAUDE.md"), "Use tabs.\n");
  const agentId = String(await runtime.command({ type: "createTask", name: "Rules" }));
  await runtime.command({ type: "send", agentId, text: "Fix it" });
  await until(() => agent(agentId).status === "done", "the turn");
  assert.equal(contexts[0], undefined, "a tool outside the repositories adds nothing");
  assert.match(contexts[1] ?? "", /Use tabs\./, "a command run in the repository brings its instructions");
  assert.equal(contexts[2], undefined, "they are sent once");
  assert.match(contexts[3] ?? "", /Use tabs\./, "a background agent has its own context and gets them too");
});

test("Claude subagents appear as native children and workspace tools reach the task", async (t) => {
  let server!: () => ClaudeAppServer;
  let toolText = "";
  const workspace = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tool-1",
        description: "Find the callers", subagent_type: "Explore" };
      yield { type: "assistant", parent_tool_use_id: "tool-1", message: { id: "c1", content: [{ type: "text", text: "Found three callers." }] } };
      yield { type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "tool-1", status: "completed", summary: "Done" };
      const threadId = [...(server() as any).toolDefinitions.keys()][0];
      const decide = (server() as any).toolDefinitions.get(threadId).find(({ name }: { name: string }) => name === "raise_product_decision");
      const outcome = await decide.handler({ question: "Terse or detailed notes?" }, {});
      toolText = outcome.content[0].text;
      yield result([first.uuid]);
    },
  ]);
  server = workspace.server;
  const { runtime, agent } = workspace;
  const agentId = String(await runtime.command({ type: "createTask", name: "Explore" }));
  await runtime.command({ type: "send", agentId, text: "Who calls this?" });
  await until(() => agent(agentId).status !== "working" && agent(agentId).messages.some(({ productQuestion }) => productQuestion), "the turn");
  const child = runtime.snapshot().agents.find(({ parentId }) => parentId === agentId)!;
  assert.equal(child.name, "Find the callers");
  assert.equal(child.status, "done");
  assert.deepEqual(child.messages.map(({ text }) => text), ["Found three callers."]);
  assert.match(toolText, /questionId/);
});

test("steering keeps the turn open until Claude answers every message sent to it", async (t) => {
  let release!: () => void;
  const steered = new Promise<void>((resolve) => { release = resolve; });
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield { type: "system", subtype: "init" };
      await steered;
      const steer = await io.nextUser();
      assert.equal(steer.priority, "now");
      yield* reply("m1", "Answering the first message");
      yield result([first.uuid]);
      yield* reply("m2", "Answering the steer");
      yield result([steer.uuid]);
    },
  ]);
  const agentId = String(await runtime.command({ type: "createTask", name: "Steer" }));
  await runtime.command({ type: "send", agentId, text: "Start" });
  await until(() => agent(agentId).canSteer, "a steerable turn");
  await runtime.command({ type: "steer", agentId, text: "Also check the docs" });
  release();
  await until(() => agent(agentId).status === "done", "the turn");
  assert.deepEqual(agent(agentId).messages.filter(({ role }) => role === "assistant").map(({ text }) => text),
    ["Answering the first message", "Answering the steer"]);
});

const backgroundAgent = (toolUseId: string, description: string) =>
  ({ type: "system", subtype: "task_started", task_id: `task-${toolUseId}`, tool_use_id: toolUseId, description,
    subagent_type: "general-purpose", is_backgrounded: true });
const agentDone = (toolUseId: string, summary: string) =>
  ({ type: "system", subtype: "task_notification", task_id: `task-${toolUseId}`, tool_use_id: toolUseId, status: "completed", summary });

test("background subagents keep the turn open so the task can ask and hear answers while they run", async (t) => {
  let server!: () => ClaudeAppServer;
  let finishChild!: () => void;
  const childMayFinish = new Promise<void>((resolve) => { finishChild = resolve; });
  const workspace = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      assert.match(io.options.systemPrompt.append, /background subagents keep your turn open/);
      yield { type: "system", subtype: "init" };
      yield backgroundAgent("tool-1", "Implement map-shell");
      yield* reply("m1", "The implementer is running. One question first.");
      const threadId = [...(server() as any).toolDefinitions.keys()][0];
      const decide = (server() as any).toolDefinitions.get(threadId).find(({ name }: { name: string }) => name === "raise_product_decision");
      await decide.handler({ question: "Orchestra (2) or (2) Orchestra?" }, {});
      // Claude ends its response here; in Orchestra the turn must survive with the subagent still running.
      yield result([first.uuid]);
      const answer = await io.nextUser();
      assert.match(answer.message.content, /Answer: Orchestra \(2\)/);
      yield* reply("m2", "Noted, I'll tell the implementer.");
      yield result([answer.uuid]);
      const status = await io.nextUser();
      assert.equal(status.message.content, "How is it going?");
      yield* reply("m3", "Still implementing.");
      yield result([status.uuid]);
      await childMayFinish;
      yield { type: "assistant", parent_tool_use_id: "tool-1", message: { id: "c1", content: [{ type: "text", text: "Committed on exp1/map-shell." }] } };
      yield agentDone("tool-1", "Committed");
      // Claude Code resumes the parent on the task notification.
      yield* reply("m4", "map-shell is ready for review.");
      yield result([]);
    },
  ]);
  server = workspace.server;
  const { runtime, agent } = workspace;
  const agentId = String(await runtime.command({ type: "createTask", name: "Backlog" }));
  await runtime.command({ type: "send", agentId, text: "Implement the backlog" });
  await until(() => agent(agentId).awaitingSubagents === 1, "the turn to wait for its subagent");
  assert.equal(agent(agentId).status, "working");
  const child = () => runtime.snapshot().agents.find(({ parentId }) => parentId === agentId)!;
  assert.equal(child().status, "working");

  const question = agent(agentId).messages.find(({ productQuestion }) => productQuestion?.status === "pending")!;
  await runtime.command({ type: "answerProductQuestion", agentId, questionId: question.id, text: "Orchestra (2)" });
  await until(() => agent(agentId).messages.some(({ text }) => text === "Noted, I'll tell the implementer."), "the answer to reach Claude");
  assert.equal(agent(agentId).messages.find(({ id }) => id === question.id)!.productQuestion!.status, "answered");
  assert.equal(agent(agentId).queueDepth, 0);

  await until(() => agent(agentId).awaitingSubagents === 1, "the turn to wait again");
  await runtime.command({ type: "send", agentId, text: "How is it going?" });
  await until(() => agent(agentId).messages.some(({ text }) => text === "Still implementing."), "the live reply");
  assert.equal(agent(agentId).queueDepth, 0);
  assert.equal(child().status, "working");

  finishChild();
  await until(() => agent(agentId).status === "done", "the turn to end after the subagent");
  assert.equal(child().status, "done");
  assert.equal(agent(agentId).awaitingSubagents, undefined);
  assert.ok(agent(agentId).messages.some(({ text }) => text === "map-shell is ready for review."));
});

test("background shell commands keep the turn open, and a subagent stays working until its own command finishes", async (t) => {
  let finishCommands!: () => void;
  const commandsMayFinish = new Promise<void>((resolve) => { finishCommands = resolve; });
  const shell = (taskId: string, toolUseId: string, parentTaskId?: string) =>
    ({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: toolUseId, description: "sleep 5",
      task_type: "local_bash", is_backgrounded: true, ...(parentTaskId ? { parent_task_id: parentTaskId } : {}) });
  const shellDone = (taskId: string, toolUseId: string) => [
    { type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "completed" } },
    { type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: toolUseId, status: "completed", summary: "exit code 0" },
  ];
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield backgroundAgent("tool-1", "Fetch example.com");
      // The subagent and the parent each start a background command, as Claude Code makes them do for a plain sleep.
      yield shell("bash-b", "tool-b", "task-tool-1");
      yield shell("bash-p", "tool-p");
      yield { type: "assistant", parent_tool_use_id: "tool-1", message: { id: "c1", content: [{ type: "text", text: "Started it." }] } };
      yield agentDone("tool-1", "Started it.");
      yield* reply("m1", "I'll report once both commands finish.");
      yield result([first.uuid]);
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
      await commandsMayFinish;
      yield* shellDone("bash-p", "tool-p");
      yield* shellDone("bash-b", "tool-b");
      // The parent's own command resumes it, and it may end its response before Claude Code resumes the subagent.
      yield* reply("m1b", "My command finished; B is still reporting.");
      yield result([]);
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
      await new Promise((resolve) => setTimeout(resolve, 30));
      // Claude Code resumes the subagent to read its command's output, then the parent.
      yield backgroundAgent("tool-1", "Fetch example.com");
      yield { type: "assistant", parent_tool_use_id: "tool-1", message: { id: "c2", content: [{ type: "text", text: "HTTP/2 200" }] } };
      yield agentDone("tool-1", "HTTP/2 200");
      yield* reply("m2", "A done; B got HTTP/2 200.");
      yield result([]);
    },
  ], { wakeDelayMs: 60_000 });
  const agentId = String(await runtime.command({ type: "createTask", name: "Shells" }));
  await runtime.command({ type: "send", agentId, text: "Go" });
  const child = () => runtime.snapshot().agents.find(({ parentId }) => parentId === agentId)!;
  await until(() => agent(agentId).awaitingSubagents === 1, "the turn to wait for the commands");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(agent(agentId).status, "working");
  assert.equal(child().status, "working");

  finishCommands();
  await until(() => agent(agentId).status === "done", "the turn to end after the commands");
  assert.equal(child().status, "done");
  assert.ok(child().messages.some(({ text }) => text === "HTTP/2 200"));
  assert.ok(agent(agentId).messages.some(({ text }) => text === "A done; B got HTTP/2 200."));
});

test("a failed background command, and one cut off when the turn ends, are reported in the chat", async (t) => {
  const shell = (taskId: string, toolUseId: string, description: string, parentTaskId?: string) =>
    ({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: toolUseId, description,
      task_type: "local_bash", is_backgrounded: true, ...(parentTaskId ? { parent_task_id: parentTaskId } : {}) });
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield backgroundAgent("tool-1", "Fetch example.com");
      yield shell("bash-b", "tool-b", "curl example.com", "task-tool-1");
      yield shell("bash-p", "tool-p", "sleep 600");
      yield { type: "system", subtype: "task_updated", task_id: "bash-b", patch: { status: "failed" } };
      yield { type: "system", subtype: "task_notification", task_id: "bash-b", tool_use_id: "tool-b", status: "failed", summary: "exit code 6" };
      yield agentDone("tool-1", "curl failed.");
      // The turn fails while the parent's own command still runs, so closing the query stops it.
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Claude stopped."], user_message_uuids: [first.uuid],
        usage: { input_tokens: 1, output_tokens: 1 } };
    },
  ], { wakeDelayMs: 60_000 });
  const agentId = String(await runtime.command({ type: "createTask", name: "Failing shells" }));
  await runtime.command({ type: "send", agentId, text: "Go" });
  await until(() => agent(agentId).status === "error", "the failed turn");
  const child = runtime.snapshot().agents.find(({ parentId }) => parentId === agentId)!;
  const childNotice = child.messages.find(({ role, kind }) => role === "system" && kind === "warning");
  assert.match(childNotice?.text ?? "", /The background command "curl example.com" failed\./, "the subagent's chat names its failed command");
  const notice = agent(agentId).messages.find(({ role, kind, text }) => role === "system" && kind === "warning" && /still running/.test(text));
  assert.match(notice?.text ?? "", /"sleep 600"/, "the task's chat names the command the turn's end stopped");
});

test("a background command still running after the agent's reply ends the turn after the time limit", async (t) => {
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield { type: "system", subtype: "task_started", task_id: "bash-dev", tool_use_id: "tool-dev", description: "npm run dev",
        task_type: "local_bash", is_backgrounded: true };
      yield* reply("m1", "The dev server is running.");
      yield result([first.uuid]);
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
      // A dev server never finishes.
      await new Promise(() => {});
    },
  ], { wakeDelayMs: 60_000, backgroundLimitMs: 80 });
  const agentId = String(await runtime.command({ type: "createTask", name: "Dev server" }));
  await runtime.command({ type: "send", agentId, text: "Start the dev server" });
  await until(() => agent(agentId).awaitingCommands === 1, "the turn to wait for the command");
  assert.equal(agent(agentId).status, "working");
  await until(() => agent(agentId).status === "done", "the time limit to end the turn");
  assert.equal(agent(agentId).awaitingCommands, undefined);
  const notice = agent(agentId).messages.find(({ role, kind }) => role === "system" && kind === "warning");
  assert.match(notice?.text ?? "", /still running 0 minutes after the agent's last reply.*"npm run dev"/);
});

test("a task left idle after its last background subagent is prompted to continue", async (t) => {
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield backgroundAgent("tool-1", "Review the branch");
      yield* reply("m1", "Reviewer started.");
      yield result([first.uuid]);
      yield agentDone("tool-1", "No issues found");
      // This Claude Code does not resume the parent by itself.
      const wake = await io.nextUser();
      assert.match(wake.message.content, /background subagents have finished/);
      yield* reply("m2", "The review found no issues.");
      yield result([wake.uuid]);
    },
  ], { wakeDelayMs: 20 });
  const agentId = String(await runtime.command({ type: "createTask", name: "Review" }));
  await runtime.command({ type: "send", agentId, text: "Review it" });
  await until(() => agent(agentId).status === "done", "the turn");
  assert.deepEqual(agent(agentId).messages.filter(({ role }) => role === "assistant").map(({ text }) => text),
    ["Reviewer started.", "The review found no issues."]);
});

test("Claude reporting idle with no background subagents left ends a waiting turn", async (t) => {
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield backgroundAgent("tool-1", "Explore");
      yield result([first.uuid]);
      yield agentDone("tool-1", "Done");
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
      await new Promise(() => {});
    },
  ], { wakeDelayMs: 60_000 });
  const agentId = String(await runtime.command({ type: "createTask", name: "Idle" }));
  await runtime.command({ type: "send", agentId, text: "Go" });
  await until(() => agent(agentId).status === "done", "the turn");
});

test("stopping a turn that waits for background subagents stops them too", async (t) => {
  const { runtime, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield backgroundAgent("tool-1", "Long job");
      yield result([first.uuid]);
      // Closing the input ends Claude Code, as stopping does for the real CLI.
      while (await io.nextUser()) { /* drain */ }
    },
  ]);
  const agentId = String(await runtime.command({ type: "createTask", name: "Stop waiting" }));
  await runtime.command({ type: "send", agentId, text: "Go" });
  await until(() => agent(agentId).awaitingSubagents === 1, "the waiting turn");
  await runtime.command({ type: "cancel", agentId });
  await until(() => agent(agentId).status !== "working", "the stopped turn");
  assert.equal(agent(agentId).status, "idle");
  const child = runtime.snapshot().agents.find(({ parentId }) => parentId === agentId)!;
  assert.notEqual(child.status, "working");
});

test("a Claude turn left running by a stopped server is reported as interrupted", () => {
  const root = mkdtempSync(join(tmpdir(), "orchestra-claude-journal-"));
  try {
    const path = join(root, "journal.json");
    writeFileSync(path, JSON.stringify({ version: 1, threads: [{ id: "thread-1", started: true,
      turns: [{ id: "turn-1", status: "inProgress", items: [] }] }] }));
    const server = new ClaudeAppServer(path, (() => { throw new Error("unused"); }) as any);
    return server.call<any>("thread/resume", { threadId: "thread-1", cwd: root }).then((resumed) => {
      assert.equal(resumed.thread.status.type, "idle");
      assert.equal(resumed.initialTurnsPage.data[0].status, "interrupted");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stopping a Claude turn ends it at the next result, even with unanswered steering", async (t) => {
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => { release = resolve; });
  const { runtime, agent, fake } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield { type: "system", subtype: "init" };
      await stopped;
      assert.equal(io.interrupted(), true);
      yield { type: "result", subtype: "error_during_execution", is_error: true, usage: {}, user_message_uuids: [first.uuid], errors: [] };
    },
  ]);
  const agentId = String(await runtime.command({ type: "createTask", name: "Stop" }));
  await runtime.command({ type: "send", agentId, text: "Start" });
  await until(() => agent(agentId).canSteer, "a steerable turn");
  await runtime.command({ type: "steer", agentId, text: "Then do more" });
  await runtime.command({ type: "cancel", agentId });
  release();
  await until(() => agent(agentId).status !== "working", "the stopped turn");
  assert.equal(agent(agentId).status, "idle");
  assert.equal(fake.turns.length, 1);
});

test("Claude lists its models for the picker and applies a task's model and effort from the next query", async (t) => {
  const { runtime, fake, agent } = await claudeWorkspace(t, [
    async function* (io) {
      const first = await io.nextUser();
      yield* reply("m1", "One");
      yield result([first.uuid]);
    },
    async function* (io) {
      const next = await io.nextUser();
      yield* reply("m2", "Two");
      yield result([next.uuid]);
    },
    async function* (io) {
      const next = await io.nextUser();
      yield* reply("m3", "Three");
      yield result([next.uuid]);
    },
  ]);
  const agentId = String(await runtime.command({ type: "createTask", name: "Chat", effort: "low" }));
  await runtime.command({ type: "send", agentId, text: "Hello" });
  await until(() => agent(agentId).status === "done", "the first turn");
  assert.equal(fake.turns[0].options.model, undefined);
  assert.equal(fake.turns[0].options.effort, "low");

  await runtime.command({ type: "setModel", agentId, model: "sonnet", effort: "max" });
  await runtime.command({ type: "send", agentId, text: "Again" });
  await until(() => agent(agentId).messages.some(({ text }) => text === "Two") && agent(agentId).status === "done", "the second turn");
  assert.equal(fake.turns[1].options.model, "sonnet");
  assert.equal(fake.turns[1].options.effort, "max");

  // The "Default" row returns to Claude Code's default model.
  await runtime.command({ type: "setModel", agentId, model: null, effort: null });
  await runtime.command({ type: "send", agentId, text: "Once more" });
  await until(() => agent(agentId).messages.some(({ text }) => text === "Three") && agent(agentId).status === "done", "the third turn");
  assert.equal(fake.turns[2].options.model, undefined);
  assert.equal(fake.turns[2].options.effort, undefined);
});

test("the Claude engine answers model/list from the Agent SDK without sending a prompt", async () => {
  let prompted = false;
  let closed = false;
  const query = ({ prompt }: { prompt: AsyncIterable<any> }) => {
    void (async () => { for await (const _ of prompt) prompted = true; })();
    return {
      supportedModels: async () => [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus",
          supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
        { value: "haiku", displayName: "Haiku", description: "Fast", supportsEffort: false, supportedEffortLevels: ["low"] },
      ],
      close: () => { closed = true; },
    } as any;
  };
  const server = new ClaudeAppServer(undefined, query as any);
  const listed = await server.call<{ data: any[]; nextCursor: null }>("model/list", {});
  assert.deepEqual(listed.data.map(({ id, model, isDefault, supportedReasoningEfforts }: any) =>
    [id, model, isDefault, supportedReasoningEfforts.map(({ reasoningEffort }: any) => reasoningEffort)]), [
    ["default", "", true, ["low", "high", "max"]],
    ["haiku", "haiku", false, []],
  ]);
  assert.equal(listed.nextCursor, null);
  assert.equal(closed, true);
  assert.equal(prompted, false);
  await server.close();
});

test("a failed Claude model list is remembered briefly instead of asking Claude Code again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orchestra-claude-models-"));
  let probes = 0;
  const query = () => {
    probes += 1;
    return { supportedModels: async () => { throw new Error("not signed in"); }, close() {} } as any;
  };
  const store = workspaceStore(root, join(root, "state"), "engine:claude");
  const runtime = new WorkspaceRuntime({ cwd: root, engine: "claude", store,
    createServer: () => new ClaudeAppServer(store.claudeJournalPath, query as any) });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  await runtime.start();
  const [first, second] = await Promise.all([runtime.listModels(), runtime.listModels()]);
  assert.match(first.error ?? "", /not signed in/);
  assert.equal(first, second);
  await runtime.listModels();
  assert.equal(probes, 1);
});

test("Codex workspaces keep naming Codex in their messages", () => {
  const runtime = new WorkspaceRuntime({ cwd: tmpdir(), demo: true });
  assert.equal((runtime as any).engineName, "Codex");
  assert.equal(runtime.snapshot().provider.name, "codex");
});
