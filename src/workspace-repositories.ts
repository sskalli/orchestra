// The Git repositories inside the workspace's folders. A task reads all of them and writes one once the user allows it.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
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

function findCheckouts(folder: string, depth: number, found: string[]) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((entry) => entry.name === ".git")) {
    found.push(folder);
    return;
  }
  if (depth >= searchDepth) return;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".") && !skippedFolders.has(entry.name)) {
      findCheckouts(join(folder, entry.name), depth + 1, found);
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
    const checkouts: string[] = [];
    findCheckouts(project.path, 0, checkouts);
    for (const path of checkouts) {
      const id = `${project.id}/${relative(project.path, path).split(sep).join("/")}`;
      repositories.push({ id, path, projectId: project.id, gitDirectory: await gitCommonDirectory(path) });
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
