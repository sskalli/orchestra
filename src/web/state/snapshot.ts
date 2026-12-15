// The workspace snapshot as the browser receives it.
import type { WorkspaceSnapshot } from "../../shared/types.ts";

export type Snapshot = WorkspaceSnapshot;
export type Agent = Snapshot["agents"][number];
