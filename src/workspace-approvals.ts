// Turning an engine's permission request into the approval card the user reviews.
import { dirname, isAbsolute } from "node:path";
import { homedir } from "node:os";
import type { Event } from "./app-server.ts";
import { commandFolders, insideFolder, realLocation, repositoryContaining } from "./workspace-repositories.ts";
import type { WorkspaceRepository } from "./workspace-repositories.ts";
import type { AgentSession, ApprovalOffer, ApprovalResponses } from "./workspace-session.ts";
import type { PermissionApproval, WorkspaceMessage } from "./workspace-types.ts";

// Characters that can hide or reorder what the user reviews on an approval card.
export const unsafeDisplayText = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

export function commandDecline(params: Event["params"]) {
  const decisions = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined;
  // "cancel" also interrupts the turn, so prefer "decline" whenever Codex offers it.
  const stopsTurn = !!decisions && !decisions.includes("decline");
  return { response: { decision: stopsTurn ? "cancel" : "decline" }, stopsTurn };
}

/** Lists requested paths for review. Incomplete means the card could not show everything an approval would grant. */
export function permissionPaths(raw: unknown) {
  const profile = raw && typeof raw === "object" ? raw as Record<string, any> : {};
  const fileSystem = profile.fileSystem && typeof profile.fileSystem === "object" ? profile.fileSystem : {};
  let complete = true;
  const special = (value: any) => {
    const kind = typeof value === "string" ? value : value?.kind;
    if (typeof kind !== "string") return undefined;
    const detail = typeof value?.subpath === "string" ? value.subpath : typeof value?.path === "string" ? value.path : undefined;
    return detail ? `[${kind}] ${detail}` : `[${kind}]`;
  };
  const display = (path: any) => typeof path === "string" ? path
    : path?.type === "path" && typeof path.path === "string" ? path.path
    : path?.type === "glob_pattern" && typeof path.pattern === "string" ? path.pattern
    : path?.type === "special" ? special(path.value) : undefined;
  const collect = (legacy: unknown, access: string) => {
    const entries = [
      ...(Array.isArray(legacy) ? legacy : []),
      ...(Array.isArray(fileSystem.entries) ? fileSystem.entries.filter((entry: any) => entry?.access === access).map((entry: any) => entry.path) : []),
    ].map(display);
    if (entries.some((path) => !path || unsafeDisplayText.test(path)) || entries.length > 100) complete = false;
    return [...new Set(entries.filter((path): path is string => !!path))].slice(0, 100);
  };
  const writePaths = collect(fileSystem.write, "write");
  const readPaths = collect(fileSystem.read, "read");
  if (Array.isArray(fileSystem.entries) && fileSystem.entries.some((entry: any) => !["read", "write", "deny"].includes(entry?.access))) complete = false;
  return {
    complete,
    paths: { ...(writePaths.length ? { writePaths } : {}), ...(readPaths.length ? { readPaths } : {}) },
    network: profile.network?.enabled === true,
  };
}

/** What an approval card shows for a network request that names no host. */
export const networkAccessLabel = "Network access";

export function networkHost(context: unknown) {
  const host = (context as { host?: unknown } | null | undefined)?.host;
  return typeof host === "string" && host && !unsafeDisplayText.test(host) ? host : undefined;
}

export function approvalSummary(kind: NonNullable<PermissionApproval["kind"]>) {
  return kind === "fileChange" ? "Permission requested to change files."
    : kind === "permissions" ? "Permission requested for additional access."
    : "Permission requested to run a command outside the sandbox.";
}

/** The agent's latest words in this turn, or a subagent's latest words, shortened for an approval card. */
export function approvalContext(asker: AgentSession, turnMessage?: WorkspaceMessage) {
  const messages = asker.agent.messages;
  const from = turnMessage ? messages.indexOf(turnMessage) + 1 : 0;
  if (turnMessage && !from) return undefined;
  const said = messages.slice(from).findLast((entry) => entry.role === "assistant" && entry.text.trim())?.text.trim();
  if (!said) return undefined;
  return said.length > 600 ? `${said.slice(0, 599).trimEnd()}…` : said;
}

/** The card for an engine's permission request, and the reply each choice sends; undefined for a request Orchestra cannot show. */
export function approvalOffer(method: string, params: Event["params"], fileChanges: Map<string, string[]> | undefined): ApprovalOffer | undefined {
  const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim().slice(0, 2400) : undefined;
  const label = (value: unknown, limit: number) =>
    typeof value === "string" && value.trim() && !unsafeDisplayText.test(value) ? value.trim().slice(0, limit) : undefined;
  const summary = label(params.summary, 200);
  const requestedBy = label(params.requestedBy, 200);
  const described = { ...(summary ? { summary } : {}), ...(requestedBy ? { requestedBy } : {}) };
  const cwd = typeof params.cwd === "string" && isAbsolute(params.cwd) ? params.cwd : undefined;
  if (method === "item/commandExecution/requestApproval") {
    const { command } = params;
    if ((params.kind != null && params.kind !== "command") || typeof command !== "string" || !command.trim() ||
        command.length > 24000 || unsafeDisplayText.test(command) || !cwd) return undefined;
    // Codex lists the choices it accepts. A sandbox escalation offers accept and cancel without decline.
    const decisions = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "decline"];
    const decline = commandDecline(params);
    const responses: ApprovalResponses = { decline: decline.response };
    if (decisions.includes("accept")) responses.approve = { decision: "accept" };
    if (decisions.includes("acceptForSession")) responses.approveForSession = { decision: "acceptForSession" };
    if (!responses.approve && !responses.approveForSession) return undefined;
    const extra = permissionPaths(params.additionalPermissions);
    if (!extra.complete) return undefined;
    const network = networkHost(params.networkApprovalContext) ??
      (extra.network ? networkAccessLabel : undefined);
    return { responses, view: {
      kind: "command", ...described, command, cwd, reason, ...extra.paths, ...(network ? { network } : {}),
      ...(decline.stopsTurn ? { declineStopsTurn: true } : {}),
    } };
  }
  if (method === "item/fileChange/requestApproval") {
    const files = params.itemId ? fileChanges?.get(params.itemId) : undefined;
    const grantRoot = typeof params.grantRoot === "string" && isAbsolute(params.grantRoot) ? params.grantRoot : undefined;
    // Never ask the user to approve changes they cannot see.
    if ((!files?.length && !grantRoot) || files?.some((path) => unsafeDisplayText.test(path)) ||
        (grantRoot && unsafeDisplayText.test(grantRoot))) return undefined;
    const offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "acceptForSession", "decline"];
    return {
      responses: { approve: { decision: "accept" }, decline: { decision: "decline" },
        ...(offered.includes("acceptForSession") ? { approveForSession: { decision: "acceptForSession" } } : {}) },
      view: { kind: "fileChange", ...described, reason, ...(files?.length ? { files } : {}), ...(grantRoot ? { writePaths: [grantRoot] } : {}) },
    };
  }
  if (method === "item/permissions/requestApproval") {
    const requested = params.permissions && typeof params.permissions === "object" ? params.permissions as Record<string, unknown> : undefined;
    if (!requested || !cwd) return undefined;
    const extra = permissionPaths(requested);
    if (!extra.complete || (!extra.paths.writePaths && !extra.paths.readPaths && !extra.network)) return undefined;
    const granted = { ...(requested.fileSystem ? { fileSystem: requested.fileSystem } : {}),
      ...(requested.network ? { network: requested.network } : {}) };
    return {
      responses: {
        approve: { permissions: granted, scope: "turn" },
        approveForSession: { permissions: granted, scope: "session" },
        decline: { permissions: {}, scope: "turn" },
      },
      view: { kind: "permissions", cwd, reason, ...extra.paths, ...(extra.network ? { network: networkAccessLabel } : {}) },
    };
  }
  return undefined;
}

/**
 * What "Allow for this task" would let later turns write. A path in a workspace repository grants the whole
 * repository and its Git directory, including the folder a command runs in. Elsewhere it grants requested write
 * paths, or the folders of edited files; a folder taken from a single file never widens to the home folder or the
 * filesystem root, and a command's working directory outside the repositories is not granted, since a command can
 * be escalated for reasons other than writing there.
 */
export function grantFolders(session: AgentSession, view: Omit<PermissionApproval, "status">, writable: string[], workspaceRepositories: readonly WorkspaceRepository[]) {
  const granted = session.agent.directTask?.projectIds ?? [];
  const tooBroad = (folder: string) => folder === dirname(folder) || insideFolder(folder, homedir());
  const repositories: WorkspaceRepository[] = [];
  const folders: string[] = [];
  const candidates = [
    ...(view.writePaths ?? []).map((path) => ({ path, folder: true })),
    ...(view.files ?? []).map((file) => ({ path: dirname(file), folder: !tooBroad(dirname(file)) })),
    // A request for network access is about a host, not the folder the command runs in.
    ...(view.kind === "command" && view.cwd && !view.network ? [{ path: view.cwd, folder: false }] : []),
    // An agent working from its task folder runs `cd /repo && …`: the repository it changes into is the one it works in.
    ...(view.kind === "command" && !view.network ? commandFolders(view.command).map((path) => ({ path, folder: false })) : []),
  ];
  for (const { path, folder } of candidates) {
    if (!isAbsolute(path)) continue;
    const repository = repositoryContaining(workspaceRepositories, path);
    if (repository) {
      if (tooBroad(repository.path)) continue;
      if (!granted.includes(repository.id) && !repositories.includes(repository)) repositories.push(repository);
    } else if (folder && !writable.some((root) => insideFolder(root, path)) && !folders.includes(path)) folders.push(path);
  }
  const repositoryFolders = repositories.flatMap(({ path, gitDirectory }) =>
    [path, ...(gitDirectory && !insideFolder(path, gitDirectory) ? [gitDirectory] : [])])
    .filter((path) => !writable.some((root) => insideFolder(root, path)));
  return { folders: [...new Set([...repositoryFolders, ...folders])], repositories: repositories.map(({ id }) => id) };
}

/** A file change or write permission that stays inside folders the task may already write. */
export function alreadyWritable(view: Omit<PermissionApproval, "status">, writableRoots: string[]) {
  if (view.kind === "command" || view.network || view.readPaths?.length) return false;
  const paths = [...(view.files ?? []), ...(view.writePaths ?? [])];
  const writable = writableRoots.map((root) => realLocation(root));
  // Both the path as given and where it leads must stay inside, so a link out of a repository still asks.
  return paths.length > 0 && paths.every((path) => isAbsolute(path) &&
    [path, realLocation(path)].every((location) => writable.some((root) => insideFolder(root, location))));
}
