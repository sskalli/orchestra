import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveProjects } from "../../src/server/projects.ts";
import { commandFolders, commandPaths, discoverRepositories, instructionContext, instructionFiles, repositoryContaining } from "../../src/server/git/repositories.ts";
import { homedir } from "node:os";
import { WorkspaceRuntime } from "../../src/server/runtime/runtime.ts";
import { workspaceStore } from "../../src/server/storage/store.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A plain folder holding two checkouts, one of them nested a level deeper, and a dependency folder that is skipped. */
function folderOfCheckouts(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestra-folders-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dev = join(root, "dev");
  const checkouts = { app: join(dev, "app"), lib: join(dev, "group", "lib"), dependency: join(dev, "app2", "node_modules", "dep") };
  for (const path of Object.values(checkouts)) {
    mkdirSync(path, { recursive: true });
    git(path, "init", "-q");
    writeFileSync(join(path, "README.md"), "x\n");
    git(path, "add", "README.md");
    git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Baseline");
  }
  writeFileSync(join(dev, "notes.txt"), "not in a repository\n");
  return { root, dev, checkouts };
}

test("a workspace folder can be a plain folder of checkouts, but folders may not overlap", (t) => {
  const { dev, checkouts } = folderOfCheckouts(t);
  assert.deepEqual(resolveProjects([{ id: "dev", path: dev }]), [{ id: "dev", path: dev }]);
  assert.throws(() => resolveProjects([{ id: "dev", path: dev }, { id: "app", path: checkouts.app }]), /inside project 'dev'/);
  assert.throws(() => resolveProjects([{ id: "missing", path: join(dev, "missing") }]), /not a folder/);
});

test("repositories are found inside plain folders and named after the folder", async (t) => {
  const { dev, checkouts } = folderOfCheckouts(t);
  const found = await discoverRepositories([{ id: "dev", path: dev }]);
  assert.deepEqual(found.map(({ id, path }) => [id, path]), [["dev/app", checkouts.app], ["dev/group/lib", checkouts.lib]],
    "checkouts under dependency folders are skipped");
  assert.equal(found[0].gitDirectory, join(checkouts.app, ".git"));
  assert.equal(repositoryContaining(found, join(checkouts.lib, "src", "new.ts"))?.id, "dev/group/lib");
  assert.equal(repositoryContaining(found, join(dev, "notes.txt")), undefined);
  // A folder that is itself a checkout is one repository with the folder's ID.
  assert.deepEqual((await discoverRepositories([{ id: "app", path: checkouts.app }])).map(({ id }) => id), ["app"]);
});

test("invalid Git markers do not hide the repositories inside a workspace folder", async (t) => {
  const { dev, checkouts } = folderOfCheckouts(t);
  mkdirSync(join(dev, ".git"));
  writeFileSync(join(dev, "group", ".git"), "gitdir: /missing/orchestra-git-directory\n");
  const found = await discoverRepositories([{ id: "dev", path: dev }]);
  assert.deepEqual(found.map(({ id }) => id), ["dev/app", "dev/group/lib"]);
  assert.deepEqual(found.map(({ path }) => path), [checkouts.app, checkouts.lib]);
  assert.ok(found.every(({ gitDirectory }) => gitDirectory));
});

test("restart clears legacy empty-path repository grants and reconnects saved tasks", async (t) => {
  const { root, dev } = folderOfCheckouts(t);
  mkdirSync(join(dev, ".git"));
  const store = workspaceStore(dev, join(root, "state"));
  const seed = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }] });
  t.after(() => seed.close());
  const agent = structuredClone((seed as any).createAgent("saved-task", "Saved task", "worker").agent);
  agent.directTask = { projectIds: ["dev/", "dev/app"], folder: root };
  agent.projectId = "dev/";
  agent.status = "working";
  agent.messages = [{ id: "submitted", role: "user", text: "Continue the work", state: "streaming" }];
  store.save([{ agent, threadId: "saved-thread", run: { messageId: "submitted", turnId: "saved-turn" } }]);
  const requests: string[] = [];
  const server = {
    call: async (method: string): Promise<any> => {
      requests.push(method);
      if (method === "initialize") return {};
      if (method === "account/read") return { account: { type: "chatgpt" } };
      if (method === "thread/resume") return { modelProvider: "openai", thread: {
        id: "saved-thread", status: { type: "idle" }, turns: [{ id: "saved-turn", status: "interrupted" }],
      } };
      if (method === "model/list") return { data: [] };
      if (method === "skills/list") return { data: [] };
      throw new Error(`Unexpected fixture RPC ${method}`);
    },
    notify: () => {}, reply: () => {}, reject: () => {}, close: async () => {},
  };
  const runtime = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }], store, createServer: () => server });
  t.after(() => runtime.close());
  await runtime.start();
  assert.equal(runtime.snapshot().provider.state, "ready", runtime.snapshot().provider.message);
  assert.ok(requests.includes("thread/resume"));
  const restored = runtime.snapshot().agents.find(({ id }) => id === agent.id)!;
  assert.deepEqual(restored.directTask?.projectIds, ["dev/app"]);
  assert.equal(restored.directTask?.folder, root);
  assert.equal(restored.projectId, undefined);
  assert.equal(restored.unavailableReason, undefined);
  assert.equal(restored.messages[0].text, "Continue the work");
  assert.ok(restored.messages.some(({ text }) => /cleared an invalid write permission/.test(text)));
  await runtime.close();
  const saved = store.load()![0];
  assert.equal(saved.threadId, "saved-thread");
  assert.deepEqual(saved.agent.directTask?.projectIds, ["dev/app"]);
  const notices = saved.agent.messages.filter(({ text }) => /cleared an invalid write permission/.test(text)).length;
  const reopened = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }] });
  t.after(() => reopened.close());
  (reopened as any).restore([saved]);
  assert.equal(reopened.snapshot().agents.find(({ id }) => id === agent.id)!.messages.filter(({ text }) => /cleared an invalid write permission/.test(text)).length, notices);
});

test("the topbar lists every repository found in a plain folder", async (t) => {
  const { root, dev, checkouts } = folderOfCheckouts(t);
  const empty = join(root, "empty");
  mkdirSync(empty);
  const runtime = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }, { id: "empty", path: empty }] });
  t.after(() => runtime.close());
  await (runtime as any).refreshRepositories();
  assert.deepEqual(runtime.snapshot().repositories, [
    { id: "dev/app", path: checkouts.app }, { id: "dev/group/lib", path: checkouts.lib }, { id: "empty", path: empty },
  ], "a folder holding no repository still shows");
});

test("the folders a command changes into are read from cd and git -C", () => {
  assert.deepEqual(commandFolders("cd /home/u/dev/app && git status; cd $TMPDIR/x && ls"), ["/home/u/dev/app"]);
  assert.deepEqual(commandFolders("git -C '/srv/lib' log -1 && pushd ~/dev/web"), ["/srv/lib", join(homedir(), "dev/web")]);
  assert.deepEqual(commandFolders("cat /etc/hosts && /opt/tool/bin/tsc -p ."), [], "other absolute paths are not folders the command works in");
  assert.deepEqual(commandFolders(undefined), []);
});

test("allowing a command that changes into a repository grants that repository", async (t) => {
  const { root, dev, checkouts } = folderOfCheckouts(t);
  const runtime = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }] });
  t.after(() => runtime.close());
  const internal = runtime as any;
  internal.setProvider("ready");
  let sequence = 0;
  const replies = new Map<string, unknown>();
  internal.server = {
    call: async (method: string) => {
      if (method === "thread/start") return { thread: { id: `thread-${++sequence}` }, modelProvider: "openai" };
      if (method === "turn/start") return { turn: { id: `turn-${++sequence}`, status: "inProgress" } };
      throw new Error(`Unexpected fixture RPC ${method}`);
    },
    reply: (id: string, value: unknown) => replies.set(id, value),
    close: async () => {},
  };
  const agentId = String(await runtime.command({ type: "createTask", name: "Review the app" }));
  const task = internal.sessions.get(agentId);
  await runtime.command({ type: "send", agentId, text: "Review the app." });
  const cards = () => runtime.snapshot().agents.find(({ id }) => id === agentId)!.messages.filter(({ commandApproval }) => commandApproval);
  // The command starts in the task's own folder, outside every repository, and changes into one.
  const taskFolder = join(root, "task-folder");
  mkdirSync(taskFolder);
  await internal.onRequest({ id: "review", method: "item/commandExecution/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "review", command: `cd ${checkouts.app} && git fetch origin`,
    cwd: taskFolder, availableDecisions: ["accept", "acceptForSession", "decline"] } });
  assert.deepEqual(cards().at(-1)!.commandApproval?.grantRepositories, ["dev/app"]);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "approveForSession" });
  assert.deepEqual(task.agent.directTask.projectIds, ["dev/app"]);
});

test("a task in a folder of checkouts is allowed one repository at a time", async (t) => {
  const { dev, checkouts } = folderOfCheckouts(t);
  const runtime = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }] });
  t.after(() => runtime.close());
  const internal = runtime as any;
  internal.setProvider("ready");
  let sequence = 0;
  const requests: { method: string; params: any }[] = [];
  const replies = new Map<string, unknown>();
  internal.server = {
    call: async (method: string, params: any) => {
      requests.push({ method, params });
      if (method === "thread/start") return { thread: { id: `thread-${++sequence}` }, modelProvider: "openai" };
      if (method === "turn/start") return { turn: { id: `turn-${++sequence}`, status: "inProgress" } };
      throw new Error(`Unexpected fixture RPC ${method}`);
    },
    reply: (id: string, value: unknown) => replies.set(id, value),
    close: async () => {},
  };
  const agentId = String(await runtime.command({ type: "createTask", name: "Fix the app" }));
  const task = internal.sessions.get(agentId);
  writeFileSync(join(checkouts.app, "AGENTS.md"), "Run npm test before committing.\n");
  writeFileSync(join(checkouts.lib, "AGENTS.md"), "Library rules.\n");
  await runtime.command({ type: "send", agentId, text: "Fix the app." });
  assert.equal(requests.findLast(({ method }) => method === "turn/start")!.params.additionalContext.orchestra_repository_instructions, undefined,
    "no repository's instructions are sent before the task works in one");
  // Codex reports where its commands run; that repository's instructions follow with the next turn.
  internal.onEvent({ method: "item/completed", params: { threadId: task.threadId, turnId: task.run.turn.id,
    item: { id: "look", type: "commandExecution", command: "rg TODO src", cwd: checkouts.app, status: "completed", exitCode: 0 } } });
  const cards = () => runtime.snapshot().agents.find(({ id }) => id === agentId)!.messages.filter(({ commandApproval }) => commandApproval);

  // A command the agent runs in a repository can allow that repository for the task.
  await internal.onRequest({ id: "lib-command", method: "item/commandExecution/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "lib-command", command: "git switch -c fix",
    cwd: join(checkouts.lib, "src"), availableDecisions: ["accept", "acceptForSession", "decline"] } });
  assert.deepEqual(cards().at(-1)!.commandApproval?.grantRepositories, ["dev/group/lib"]);
  assert.deepEqual(cards().at(-1)!.commandApproval?.grantPaths, [checkouts.lib]);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "decline" });
  assert.deepEqual(task.agent.directTask.projectIds, [], "declining grants nothing");

  // A file in a plain folder, outside any repository, grants only that folder.
  internal.onEvent({ method: "item/started", params: { threadId: task.threadId, turnId: task.run.turn.id,
    item: { id: "notes", type: "fileChange", changes: [{ path: join(dev, "notes.txt"), kind: { type: "update" }, diff: "" }] } } });
  await internal.onRequest({ id: "notes", method: "item/fileChange/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "notes" } });
  assert.deepEqual(cards().at(-1)!.commandApproval?.grantPaths, [dev]);
  assert.equal(cards().at(-1)!.commandApproval?.grantRepositories, undefined);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "approve" });

  internal.onEvent({ method: "item/started", params: { threadId: task.threadId, turnId: task.run.turn.id,
    item: { id: "patch", type: "fileChange", changes: [{ path: join(checkouts.app, "src", "main.ts"), kind: { type: "add" }, diff: "" }] } } });
  await internal.onRequest({ id: "app-file", method: "item/fileChange/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "patch" } });
  assert.deepEqual(cards().at(-1)!.commandApproval?.grantPaths, [checkouts.app]);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "approveForSession" });
  assert.deepEqual(replies.get("app-file"), { decision: "acceptForSession" });
  assert.deepEqual(task.agent.directTask.projectIds, ["dev/app"]);
  assert.deepEqual(runtime.diffSources(agentId)?.map(({ projectId, path }) => [projectId, path]), [["dev/app", checkouts.app]]);

  // A link from the allowed repository into another one is not a write inside the grant.
  symlinkSync(checkouts.lib, join(checkouts.app, "lib-link"));
  const before = cards().length;
  internal.onEvent({ method: "item/started", params: { threadId: task.threadId, turnId: task.run.turn.id,
    item: { id: "linked", type: "fileChange", changes: [{ path: join(checkouts.app, "lib-link", "README.md"), kind: { type: "update" }, diff: "" }] } } });
  await internal.onRequest({ id: "linked", method: "item/fileChange/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "linked" } });
  assert.equal(cards().length, before + 1, "a write through a link out of the grant still asks");
  assert.equal(replies.has("linked"), false);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "decline" });

  // Allowing a host for the task does not also grant the repository the command runs in.
  await internal.onRequest({ id: "network", method: "item/commandExecution/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "network", command: "npm install", cwd: checkouts.lib,
    networkApprovalContext: { host: "registry.example.org" }, availableDecisions: ["accept", "acceptForSession", "decline"] } });
  assert.equal(cards().at(-1)!.commandApproval?.grantRepositories, undefined);
  await runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "approveForSession" });
  assert.deepEqual(task.agent.directTask.projectIds, ["dev/app"]);

  // A grant that cannot be saved leaves no baseline or Git tracking behind for the repository.
  await internal.onRequest({ id: "unsaved", method: "item/commandExecution/requestApproval", params: {
    threadId: task.threadId, turnId: task.run.turn.id, itemId: "unsaved", command: "git switch -c fix",
    cwd: checkouts.lib, availableDecisions: ["accept", "acceptForSession", "decline"] } });
  const persist = internal.persist;
  internal.persist = () => false;
  await assert.rejects(runtime.command({ type: "resolveCommandApproval", agentId, requestId: cards().at(-1)!.id, decision: "approveForSession" }));
  internal.persist = persist;
  assert.deepEqual(task.agent.directTask.projectIds, ["dev/app"]);
  assert.deepEqual(task.agent.checkoutBases.map(({ projectId }: { projectId: string }) => projectId), ["dev/app"]);
  assert.equal(task.gitWatch.refs.has("dev/group/lib"), false);

  internal.onEvent({ method: "turn/completed", params: { threadId: task.threadId, turn: { id: task.run.turn.id, status: "completed" } } });
  await runtime.command({ type: "send", agentId, text: "Continue." });
  const policy = requests.findLast(({ method }) => method === "turn/start")!.params.sandboxPolicy;
  assert.equal(policy.type, "workspaceWrite");
  assert.ok(policy.writableRoots.includes(checkouts.app));
  assert.ok(!policy.writableRoots.includes(checkouts.lib), "other repositories in the folder still ask");
  assert.ok(!policy.writableRoots.includes(dev));
  const instructions = requests.findLast(({ method }) => method === "turn/start")!.params.additionalContext.orchestra_repository_instructions.value;
  assert.match(instructions, /Run npm test before committing\./);
  const access = JSON.parse(requests.findLast(({ method }) => method === "turn/start")!.params.additionalContext.orchestra_repository_access.value);
  assert.deepEqual(access.repositories.map(({ id, writable }: { id: string; writable: boolean }) => [id, writable]),
    [["dev/app", true], ["dev/group/lib", false]]);

  internal.onEvent({ method: "item/completed", params: { threadId: task.threadId, turnId: task.run.turn.id,
    item: { id: "again", type: "commandExecution", command: "npm test", cwd: checkouts.app, status: "completed", exitCode: 0 } } });
  internal.onEvent({ method: "turn/completed", params: { threadId: task.threadId, turn: { id: task.run.turn.id, status: "completed" } } });
  await runtime.command({ type: "send", agentId, text: "And now?" });
  assert.equal(requests.findLast(({ method }) => method === "turn/start")!.params.additionalContext.orchestra_repository_instructions, undefined,
    "instructions already in the conversation are not sent again");

  // The grant survives a restart: the nested repository's ID is valid in saved state.
  const saved = structuredClone(task.agent);
  const restored = new WorkspaceRuntime({ cwd: dev, projects: [{ id: "dev", path: dev }] }) as any;
  t.after(() => restored.close());
  restored.restore([{ agent: saved }]);
  assert.deepEqual(restored.sessions.get(agentId).agent.directTask.projectIds, ["dev/app"]);
  assert.equal(restored.sessions.get(agentId).agent.directTask.folder, task.agent.directTask.folder);
});

test("a repository's instruction files are found from its root down to the folder in use, and sent once", (t) => {
  const { dev, checkouts } = folderOfCheckouts(t);
  const repositories = [{ id: "dev/app", path: checkouts.app, projectId: "dev" }, { id: "dev/group/lib", path: checkouts.lib, projectId: "dev" }];
  mkdirSync(join(checkouts.app, "packages", "web", "src"), { recursive: true });
  writeFileSync(join(checkouts.app, "CLAUDE.md"), "Root rules.\n");
  writeFileSync(join(checkouts.app, "packages", "web", "AGENTS.md"), "Web package rules.\n");
  writeFileSync(join(dev, "AGENTS.md"), "Not in a repository.\n");
  const files = instructionFiles(repositories, [join(checkouts.app, "packages", "web", "src", "new-file.ts"), join(dev, "notes.txt")]);
  assert.deepEqual(files.map(({ file }) => file), [join(checkouts.app, "CLAUDE.md"), join(checkouts.app, "packages", "web", "AGENTS.md")]);
  const sent = new Set<string>();
  const text = instructionContext(files, sent)!;
  assert.ok(text.indexOf("Root rules.") < text.indexOf("Web package rules."), "the repository root comes first");
  assert.equal(instructionContext(files, sent), undefined, "files already sent are not sent again");
  writeFileSync(join(checkouts.lib, "AGENTS.md"), "x".repeat(20_000));
  assert.match(instructionContext(instructionFiles(repositories, [checkouts.lib]), new Set())!, /Truncated: read .*AGENTS\.md for the rest/);
  assert.deepEqual(commandPaths("cd ~/dev/app && cat '/srv/x y' /etc/hosts", "/work"),
    ["/work", join(homedir(), "dev/app"), "/srv/x", "/etc/hosts"]);
});
