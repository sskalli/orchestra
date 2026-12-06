import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export type WorkspaceProject = { id: string; path: string };

export function resolveProjects(projects: WorkspaceProject[]): WorkspaceProject[] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  if (new Set(projects.map((project) => project.id)).size !== projects.length) throw new Error("Project IDs must be unique.");
  const repositories = new Map<string, string>();
  const gitPath = (cwd: string, arg: string) => realpathSync(resolve(cwd, execFileSync("git", ["rev-parse", arg], {
    cwd, env, encoding: "utf8",
  }).trim()));
  const inside = (folder: string, path: string) => {
    const offset = relative(folder, path);
    return offset === "" || (offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset));
  };
  const resolved = projects.map(({ id, path }) => {
    const folder = resolve(path);
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Project '${id}' is not a folder: ${folder}`);
    let checkout: string;
    try {
      checkout = gitPath(folder, "--show-toplevel");
    } catch {
      // A plain folder, such as one holding several checkouts: its repositories are found inside it.
      return { id, path: realpathSync(folder) };
    }
    const repository = gitPath(checkout, "--git-common-dir");
    const existingId = repositories.get(repository);
    if (existingId !== undefined) {
      throw new Error(`Each project must be a different Git repository. Projects '${existingId}' and '${id}' share one.`);
    }
    repositories.set(repository, id);
    return { id, path: checkout };
  });
  for (const project of resolved) {
    const outer = resolved.find((other) => other !== project && inside(other.path, project.path));
    if (outer) throw new Error(`Project '${project.id}' is inside project '${outer.id}'. Configure only the outer folder.`);
  }
  return resolved.sort((a, b) => a.id.localeCompare(b.id));
}

export function defaultProject(path: string): WorkspaceProject {
  return { id: basename(resolve(path)), path };
}

export function workspaceIdentity(projects: WorkspaceProject[]): string {
  if (projects.length === 1) return projects[0].path;
  return `multi-repository:${JSON.stringify([...projects].sort((a, b) => a.id.localeCompare(b.id)))}`;
}
