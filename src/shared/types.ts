// The workspace's shared data model: what the runtime publishes to the browser and the commands it accepts.
// The browser imports only these types, never the runtime itself.
import type { ModelSettings } from "./models.ts";
import type { UsageSummary } from "./usage.ts";

/** A workspace repository: its ID in the workspace and its folder. */
export type WorkspaceProject = { id: string; path: string };

export type Duty = "lead" | "coder" | "reviewer" | "tester" | "analyser" | "designer" | "pm";
export type AgentStatus = "idle" | "working" | "attention" | "done" | "error" | "notice";
export type AgentRole = "worker";
export type SystemMessageKind = "error" | "action" | "warning" | "notice" | "success" | "git";
export type WorkspaceMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt?: number;
  kind?: SystemMessageKind;
  providerItemId?: string;
  /** The provider turn this user message started; such a message can be edited, which rewinds the conversation to before it. */
  turnId?: string;
  state?: "queued" | "streaming" | "failed" | "cancelled";
  /** A question the user resolved by hand is "resolved", without a linked answer. */
  productQuestion?: { status: "pending" | "resolved" } | { status: "answered"; answerMessageId: string };
  answersProductQuestionId?: string;
  commandApproval?: PermissionApproval;
};
export type ApprovalChoice = "approve" | "approveForSession" | "decline";
/** A native Codex permission request. Saved entries without a kind are command approvals. */
export type PermissionApproval = {
  status: "pending" | "approved" | "approved-for-session" | "declined" | "expired" | "unconfirmed";
  kind?: "command" | "fileChange" | "permissions";
  /** The engine's one-line headline for the request, used instead of the generic one for its kind. */
  summary?: string;
  /** The background agent that asked on the task's behalf. */
  requestedBy?: string;
  /** What the agent last said before asking, so the user sees why it wants this. */
  context?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  files?: string[];
  writePaths?: string[];
  readPaths?: string[];
  network?: string;
  /** Folders that Allow for this task also lets later turns write, shown on the card before the user decides. */
  grantPaths?: string[];
  /** Workspace repositories among those folders; allowing them starts the task's Git tracking there. */
  grantRepositories?: string[];
  choices?: ApprovalChoice[];
  declineStopsTurn?: boolean;
};
export type WorkspaceAgent = {
  id: string;
  name: string;
  role: AgentRole;
  parentId?: string;
  projectId?: string;
  goal?: string;
  duty?: Duty;
  modelSettings?: ModelSettings;
  nativeChild?: true;
  /**
   * A task the user talks to directly. It reads every workspace folder; `projectIds` lists the repositories the user
   * allowed it to write, and `folder` is its own working folder, fixed for the task so its sessions can resume.
   */
  directTask?: { projectIds: string[]; folder?: string };
  /** The workspace's orchestrator chat: an ordinary task the UI keeps in its own panel. At most one is active. */
  orchestrator?: true;
  /** Folders outside the workspace repositories that the user allowed this task to write for the rest of the task. */
  grantedPaths?: string[];
  /**
   * Hosts the user allowed this task to reach for the rest of the task, separately from what it may write. `*` is a
   * network approval that named no host; Codex can only turn the whole network on or off, so any entry turns it on there.
   */
  grantedHosts?: string[];
  /** The commit each writable checkout had when the task could first write it, to show the task's edits there. */
  checkoutBases?: { projectId: string; base: string }[];
  /** Linked worktrees that appeared while the task or its subagents ran, with the commit each one forked from. */
  taskWorktrees?: { projectId: string; path: string; base: string; branch?: string }[];
  status: AgentStatus;
  messages: WorkspaceMessage[];
  queueDepth: number;
  queuePaused?: boolean;
  unavailableReason?: string;
  canSteer: boolean;
  canCancel?: boolean;
  /** The agent ended its response and its turn stays open for this many background subagents. */
  awaitingSubagents?: number;
  /** The agent ended its response and its turn stays open for this many background commands. */
  awaitingCommands?: number;
  /** The provider is retrying this task's current turn, for example after a dropped stream. */
  reconnecting?: string;
  archivedAt?: number;
  lifecycleBusy?: boolean;
  lifecycleBlockedReason?: string;
};
export type WorkspaceProvider = "codex" | "claude";
export type WorkspaceSnapshot = {
  project: { name: string; path: string };
  modelProvider: string;
  projects: WorkspaceProject[];
  /** The repositories in the workspace folders, including those found inside a plain folder; the topbar filters by them. */
  repositories?: WorkspaceProject[];
  workspaceKey: string;
  provider: { name: WorkspaceProvider; state: "demo" | "connecting" | "ready" | "signed-out" | "error" | "usage-limit"; message?: string };
  agents: WorkspaceAgent[];
  usage?: Omit<UsageSummary, "byRun"> & { issue?: string };
};
export type WorkspaceCommand =
  | { type: "createTask"; name: string; model?: string | null; effort?: string | null; orchestrator?: boolean }
  | { type: "setModel"; agentId: string; model?: string | null; effort?: string | null }
  | { type: "answerProductQuestion"; agentId: string; questionId: string; text: string }
  | { type: "resolveProductQuestion"; agentId: string; questionId: string }
  | { type: "resolveCommandApproval"; agentId: string; requestId: string; decision: ApprovalChoice }
  | { type: "send" | "steer"; agentId: string; text: string }
  | { type: "editMessage"; agentId: string; messageId: string; text: string }
  | { type: "deleteQueuedMessage" | "steerQueuedMessage"; agentId: string; messageId: string }
  | { type: "resumeQueue" | "cancel"; agentId: string }
  | { type: "restore" | "delete"; agentId: string }
  | { type: "rename"; agentId: string; name: string }
  | { type: "archive"; agentId: string; stopRunning?: boolean };
