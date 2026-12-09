// The workspace snapshot as the browser receives it.
import type { WorkspaceRuntime } from "./workspace-runtime.ts";

export type Snapshot = ReturnType<WorkspaceRuntime["snapshot"]>;
export type Agent = Snapshot["agents"][number];
