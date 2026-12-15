// The changes view data: what the server sends for a task's diff and the browser renders.

/** Where a task's edits live: an isolated worktree, or a configured checkout edited in place. */
export type DiffSource = { projectId: string; mode: "worktree" | "checkout"; path: string; base: string; branch?: string };
export type DiffLineKind = "+" | "-" | " " | "@" | "\\";
/** One rendered diff line: kind, text, then old and new line numbers where they apply. */
export type DiffLine = [kind: DiffLineKind, text: string, oldLine?: number | null, newLine?: number | null];
export type DiffFileStatus = "A" | "M" | "D" | "R" | "C" | "T";
export type DiffFile = {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  lines: DiffLine[];
  /** The patch for this file had more lines than were sent. */
  truncated?: boolean;
  /** The patch for this file was not loaded because the repository's diff exceeded the size limit. */
  omitted?: boolean;
  /** An untracked file that was not read: it is too large, or there are too many untracked files. */
  skipped?: "size" | "count";
};
export type DiffGroup = {
  projectId: string;
  mode: DiffSource["mode"];
  /** Where the changes are, to tell several worktrees of one repository apart. */
  path?: string;
  branch?: string;
  base: string;
  files: DiffFile[];
  /** More files changed than were listed. */
  moreFiles?: number;
  /** Limits that hid part of the changes. */
  notices?: string[];
  error?: string;
};
export type TaskDiff = { kind: "repositories"; groups: DiffGroup[] };
