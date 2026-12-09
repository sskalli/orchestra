// What a task may do without asking, and how the Claude engine explains the requests it does pass on.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Tool caches that sandboxed commands may write in repository tasks. Package managers and tools such as Prisma
 * and Playwright fail or re-download everything when their cache in the home folder is read-only.
 */
export function toolCacheFolders(home = homedir(), platform = process.platform) {
  const folders = [join(home, ".npm"), join(home, ".cache"), join(home, ".bun", "install", "cache"), join(home, ".yarn", "berry", "cache")];
  if (platform === "darwin") folders.push(join(home, "Library", "Caches"));
  return folders.filter((folder) => existsSync(folder));
}

/**
 * The `sandbox.excludedCommands` patterns in the Claude Code settings a task loads: the user's, the managed ones and
 * the project's. Claude Code runs a matching command outside the sandbox, so Orchestra asks before it.
 */
export function excludedCommandPatterns(cwd: string, home = homedir(), platform = process.platform) {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const managed = platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : platform === "win32" ? "C:\\Program Files\\ClaudeCode\\managed-settings.json" : "/etc/claude-code/managed-settings.json";
  const files = [join(configDir, "settings.json"), managed, join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")];
  return [...new Set(files.flatMap((file) => {
    try {
      const value = JSON.parse(readFileSync(file, "utf8"))?.sandbox?.excludedCommands;
      return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())) : [];
    } catch {
      return [];
    }
  }))];
}

/**
 * Whether a shell command may run outside the sandbox because a part of it matches an excluded pattern. Claude Code
 * excludes a call only when every part matches, so this errs towards asking.
 */
export function matchesExcludedCommand(command: unknown, patterns: readonly string[]) {
  if (typeof command !== "string" || !patterns.length) return false;
  const matchers = patterns.map((pattern) => {
    const prefix = pattern.trim().replace(/(:\*|\s+\*)$/, "").trim();
    if (prefix.includes("*")) {
      const source = prefix.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return (part: string) => new RegExp(`^${source}(\\s|$)`).test(part);
    }
    return (part: string) => part === prefix || part.startsWith(prefix + " ");
  });
  return command.split(/&&|\|\||[;|&\n()]/).map((part) => part.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ""))
    .some((part) => part && matchers.some((match) => match(part)));
}

/** Claude Code asks about commands it cannot analyse before they run; these are the reasons it gives. */
const uncheckableCommand = /can't be checked|cannot be checked|obfuscation|command substitution|parenthes|brace|variable|heredoc|unparseable|could not be parsed/i;

export type ApprovalRequest = {
  toolName: string;
  input: Record<string, unknown>;
  /** The turn may write its repositories. */
  writeTurn: boolean;
  decisionReason?: string;
  blockedPath?: string;
  /** Claude Code's own one-line prompt and subtitle, when it provides them. */
  title?: string;
  description?: string;
  /** The background agent that asked, by its description, or "" when its description is unknown. */
  requestedBy?: string;
  /** The only shell command running when a network request arrived, which Claude Code does not attribute itself. */
  runningCommand?: string;
  /** The command matches `sandbox.excludedCommands` in the user's Claude Code settings. */
  excludedCommand?: boolean;
};

export type ApprovalExplanation = { summary: string; reason: string; host?: string };

const quoted = (text: string) => `“${text.replace(/\s+/g, " ").trim().slice(0, 300)}”`;

/** A headline and a plain explanation of why the user is being asked, for the approval card. */
export function explainApproval(request: ApprovalRequest): ApprovalExplanation {
  const { toolName, input, writeTurn, decisionReason, blockedPath } = request;
  const parts: string[] = [];
  let summary: string;
  let host: string | undefined;
  if (toolName === "SandboxNetworkAccess") {
    host = typeof input.host === "string" ? input.host : undefined;
    summary = host ? `Permission requested to connect to ${host}.` : "Permission requested for network access.";
    parts.push(`A command running in the sandbox wants to reach ${host ?? "a host"}, which this task is not allowed to reach yet.`);
    if (request.runningCommand?.trim()) parts.push(`The command running now is ${quoted(request.runningCommand)}.`);
    parts.push("Allow for this task lets later commands reach it without asking.");
  } else if (toolName === "Bash") {
    const outside = input.dangerouslyDisableSandbox === true || request.excludedCommand === true;
    summary = outside ? "Permission requested to run a command outside the sandbox." : "Permission requested to run a command.";
    if (request.excludedCommand && input.dangerouslyDisableSandbox !== true) {
      parts.push("Your Claude Code settings run this command outside the sandbox (sandbox.excludedCommands). It could then change any file your user account can and reach any host.");
    } else if (outside) {
      parts.push("The agent asked to run this command without the sandbox. It could then change any file your user account can and reach any host.");
    }
    if (decisionReason && uncheckableCommand.test(decisionReason)) {
      parts.push("Claude Code can't check what this command does before it runs, because it uses variables, loops, substitutions or an inline script.");
    } else if (blockedPath) {
      parts.push(`It uses a path outside this task's folders: ${blockedPath}.`);
    } else if (decisionReason && !outside) parts.push(`Claude Code: ${decisionReason}`);
    if (typeof input.description === "string" && input.description.trim()) parts.push(`The agent describes it as ${quoted(input.description)}.`);
    if (!writeTurn) parts.push("Allow for this task also lets later commands write the repository this one runs in, inside the sandbox.");
  } else if (toolName === "WebFetch" && typeof input.url === "string") {
    let site = input.url;
    try { site = new URL(input.url).host || input.url; } catch {}
    summary = `Permission requested to fetch a page from ${site}.`;
    parts.push(`The agent wants to read ${input.url} with WebFetch.`, "Allow for this task lets later fetches from this host skip asking.");
  } else if (toolName === "WebSearch") {
    summary = "Permission requested to search the web.";
    parts.push("The agent wants to run a web search, which sends the query to the search provider.");
  } else if (blockedPath) {
    summary = request.title ?? `Permission requested to use ${toolName} outside this task's folders.`;
    parts.push(`It needs ${blockedPath}, which is outside this task's folders.`);
  } else {
    summary = request.title ?? `Permission requested to use ${toolName}.`;
    if (request.description) parts.push(request.description);
    if (decisionReason) parts.push(`Claude Code: ${decisionReason}`);
  }
  if (request.requestedBy !== undefined) {
    parts.unshift(request.requestedBy ? `Asked by the background agent ${quoted(request.requestedBy)}.` : "Asked by a background agent.");
  }
  return { summary, reason: parts.join(" "), ...(host ? { host } : {}) };
}
