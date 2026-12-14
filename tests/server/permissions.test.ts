import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { excludedCommandPatterns, explainApproval, matchesExcludedCommand, toolCacheFolders } from "../../src/server/runtime/permissions.ts";

test("only tool caches that exist become writable", (t) => {
  const home = mkdtempSync(join(tmpdir(), "orchestra-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".npm"));
  mkdirSync(join(home, ".cache"));
  assert.deepEqual(toolCacheFolders(home, "linux"), [join(home, ".npm"), join(home, ".cache")]);
});

test("approval cards say in plain words why the user is asked", () => {
  const uncheckable = explainApproval({ toolName: "Bash", input: { command: "for b in a; do echo $b; done" }, writeTurn: false,
    decisionReason: "Contains brace with quote character (expansion obfuscation)" });
  assert.equal(uncheckable.summary, "Permission requested to run a command.");
  assert.match(uncheckable.reason, /can't check what this command does before it runs/);
  assert.doesNotMatch(uncheckable.reason, /obfuscation/, "Claude Code's internal wording is translated");

  const outside = explainApproval({ toolName: "Bash", input: { command: "npm ci", dangerouslyDisableSandbox: true }, writeTurn: true });
  assert.equal(outside.summary, "Permission requested to run a command outside the sandbox.");

  const network = explainApproval({ toolName: "SandboxNetworkAccess", input: { host: "api.github.com" }, writeTurn: true, requestedBy: "" });
  assert.equal(network.summary, "Permission requested to connect to api.github.com.");
  assert.equal(network.host, "api.github.com");
  assert.match(network.reason, /^Asked by a background agent\. /);
  assert.doesNotMatch(network.reason, /command running now/);
  const attributed = explainApproval({ toolName: "SandboxNetworkAccess", input: { host: "registry.npmjs.org" }, writeTurn: true,
    runningCommand: "npm  install\nleft-pad" });
  assert.match(attributed.reason, /The command running now is “npm install left-pad”\./);

  const fetch = explainApproval({ toolName: "WebFetch", input: { url: "https://example.com" }, writeTurn: true,
    title: "Claude wants to fetch example.com", description: "Reads one web page." });
  assert.equal(fetch.summary, "Permission requested to fetch a page from example.com.");
  assert.match(fetch.reason, /read https:\/\/example\.com with WebFetch/);

  const other = explainApproval({ toolName: "mcp__notes__save", input: {}, writeTurn: true,
    title: "Claude wants to save a note", description: "Writes to the notes server." });
  assert.equal(other.summary, "Claude wants to save a note");
  assert.equal(other.reason, "Writes to the notes server.");
});

test("commands the user's settings exclude from the sandbox are recognised so the task asks before them", () => {
  const patterns = ["docker", "kubectl:*", "npm run e2e *"];
  assert.equal(matchesExcludedCommand("docker run alpine", patterns), true);
  assert.equal(matchesExcludedCommand("npm test && FOO=1 kubectl get pods", patterns), true, "any part of a chain counts");
  assert.equal(matchesExcludedCommand("npm run e2e chrome", patterns), true);
  assert.equal(matchesExcludedCommand("dockerd --help", patterns), false, "a pattern matches whole words");
  assert.equal(matchesExcludedCommand("npm test", patterns), false);
  assert.equal(matchesExcludedCommand("docker ps", []), false);

  const home = mkdtempSync(join(tmpdir(), "orchestra-home-"));
  const project = mkdtempSync(join(tmpdir(), "orchestra-project-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["docker"] } }));
    mkdirSync(join(project, ".claude"));
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ sandbox: { excludedCommands: ["kubectl", 3] } }));
    writeFileSync(join(project, ".claude", "settings.json"), "not json");
    assert.deepEqual(excludedCommandPatterns(project, home, "linux"), ["docker", "kubectl"]);
  } finally {
    if (previous !== undefined) process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }

  const card = explainApproval({ toolName: "Bash", input: { command: "docker run alpine" }, writeTurn: true, excludedCommand: true });
  assert.equal(card.summary, "Permission requested to run a command outside the sandbox.");
  assert.match(card.reason, /sandbox\.excludedCommands/);
});
