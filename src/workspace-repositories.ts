// The Git repositories inside the workspace's folders. A task reads all of them and writes one once the user allows it.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { gitCommonDirectory } from "./workspace-git-activity.ts";
import type { WorkspaceProject } from "./workspace-projects.ts";

/**
 * A repository a task can be allowed to write. A folder that is itself in a Git repository is one repository with
 * the folder's ID; a plain folder holds the repositories found inside it, named `<folder ID>/<relative path>`.
 */
export type WorkspaceRepository = { id: string; path: string; projectId: string; gitDirectory?: string };

/** How deep a plain folder is searched for repositories, so a folder of checkouts is found without walking a home folder. */
const searchDepth = 3;
const skippedFolders = new Set(["node_modules", "vendor", "target", "dist", "build"]);

export function insideFolder(folder: string, path: string) {
  const offset = relative(folder, path);
  return offset === "" || (offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset));
}

/** The real location of a path, or of its nearest existing parent with the rest appended, so links are compared as Git sees them. */
export function realLocation(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = join(path, "..");
    return parent === path ? path : join(realLocation(parent), path.slice(parent.length).replace(/^[\\/]+/, ""));
  }
}

async function findCheckouts(folder: string, depth: number, found: { path: string; gitDirectory: string }[]) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((entry) => entry.name === ".git")) {
    const gitDirectory = await gitCommonDirectory(folder);
    if (gitDirectory && existsSync(gitDirectory)) {
      found.push({ path: folder, gitDirectory });
      return;
    }
  }
  if (depth >= searchDepth) return;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".") && !skippedFolders.has(entry.name)) {
      await findCheckouts(join(folder, entry.name), depth + 1, found);
    }
  }
}

/** Lists the repositories in the workspace's folders, each with its shared Git directory. */
export async function discoverRepositories(projects: readonly WorkspaceProject[]): Promise<WorkspaceRepository[]> {
  const repositories: WorkspaceRepository[] = [];
  for (const project of projects) {
    const gitDirectory = await gitCommonDirectory(project.path);
    if (gitDirectory && existsSync(gitDirectory)) {
      repositories.push({ id: project.id, path: project.path, projectId: project.id, gitDirectory });
      continue;
    }
    const checkouts: { path: string; gitDirectory: string }[] = [];
    await findCheckouts(project.path, 0, checkouts);
    for (const { path, gitDirectory } of checkouts) {
      const offset = relative(project.path, path).split(sep).join("/");
      const id = offset ? `${project.id}/${offset}` : project.id;
      repositories.push({ id, path, projectId: project.id, gitDirectory });
    }
  }
  return repositories;
}

/** The innermost repository that contains a path, so a nested checkout is granted on its own. */
export function repositoryContaining(repositories: readonly WorkspaceRepository[], path: string) {
  if (!isAbsolute(path)) return undefined;
  const real = realLocation(path);
  let best: WorkspaceRepository | undefined;
  for (const repository of repositories) {
    if ((insideFolder(repository.path, path) || insideFolder(repository.path, real)) &&
        (!best || repository.path.length > best.path.length)) best = repository;
  }
  return best;
}

/** Files a repository keeps its agent instructions in, at its root or in a subfolder such as a monorepo package. */
const instructionFileNames = ["AGENTS.md", "CLAUDE.md"];
const instructionFileLimit = 16_000;
const instructionDeliveryLimit = 48_000;

/** The folder a shell command runs in and the absolute paths it names, such as `cd /repo && …` or `cat ~/dev/app/x`. */
export function commandPaths(command: unknown, cwd?: unknown): string[] {
  const paths = typeof cwd === "string" && isAbsolute(cwd) ? [cwd] : [];
  if (typeof command !== "string") return paths;
  for (const match of command.matchAll(/(?:^|[\s"'=:(])((?:\/|~\/)[^\s"'`;|&<>()]+)/g)) {
    paths.push(match[1].startsWith("~/") ? join(homedir(), match[1].slice(2)) : match[1]);
  }
  return paths;
}

/** The absolute folders a shell command changes into, with `cd <folder>` or `git -C <folder>`, so a grant follows the work. */
export function commandFolders(command: unknown): string[] {
  if (typeof command !== "string") return [];
  const folders: string[] = [];
  for (const match of command.matchAll(/(?:^|[;&|(]\s*|\s)(?:cd|pushd|git\s+-C)\s+(["']?)((?:\/|~\/)[^\s"'`;|&<>()]*)\1/g)) {
    const folder = match[2].startsWith("~/") ? join(homedir(), match[2].slice(2)) : match[2];
    if (!folders.includes(folder)) folders.push(folder);
  }
  return folders;
}

/** The existing instruction files of the repositories these paths are in, from each repository's root down to the path. */
export function instructionFiles(repositories: readonly WorkspaceRepository[], paths: readonly string[]) {
  const files: { repository: WorkspaceRepository; file: string }[] = [];
  for (const path of paths) {
    const repository = repositoryContaining(repositories, path);
    if (!repository) continue;
    const real = realLocation(path);
    const inside = insideFolder(repository.path, path) ? path : real;
    let folder = statSync(real, { throwIfNoEntry: false })?.isDirectory() ? inside : dirname(inside);
    const folders: string[] = [];
    while (insideFolder(repository.path, folder)) {
      folders.unshift(folder);
      if (folder === repository.path) break;
      folder = dirname(folder);
    }
    for (const candidate of folders) {
      for (const name of instructionFileNames) {
        const file = join(candidate, name);
        if (!files.some((entry) => entry.file === file) && statSync(file, { throwIfNoEntry: false })?.isFile()) {
          files.push({ repository, file });
        }
      }
    }
  }
  return files;
}

/**
 * The text of instruction files not sent yet, which are then marked sent. Each file and the whole delivery are capped
 * so a large file cannot flood the conversation; the agent is told where to read the rest.
 */
export function instructionContext(files: readonly { repository: WorkspaceRepository; file: string }[], sent: Set<string>) {
  const parts: string[] = [];
  let length = 0;
  for (const { repository, file } of files) {
    if (sent.has(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (length + Math.min(text.length, instructionFileLimit) > instructionDeliveryLimit) break;
    sent.add(file);
    const shown = text.length > instructionFileLimit ? `${text.slice(0, instructionFileLimit)}\n[Truncated: read ${file} for the rest.]` : text;
    length += shown.length;
    parts.push(`Instructions from ${file} (repository ${repository.id}). Follow them while you work in that repository.\n\n${shown.trim()}`);
  }
  return parts.length ? parts.join("\n\n---\n\n") : undefined;
}
