// The card a permission request shows in the chat: what is asked, why, and the choices the engine accepts.
import { useState } from "react";
import type { ApprovalChoice, PermissionApproval, WorkspaceMessage } from "../../../shared/types.ts";

export type ResolveCommandApproval = (requestId: string, decision: ApprovalChoice) => Promise<void>;

export const commandApprovalLabels: Record<PermissionApproval["status"], string> = {
  pending: "Approval required",
  approved: "Approved once",
  "approved-for-session": "Allowed for this task",
  declined: "Declined",
  expired: "Approval expired",
  unconfirmed: "Decision delivery unconfirmed",
};

const approvalChoiceLabels: Record<ApprovalChoice, [idle: string, busy: string]> = {
  decline: ["Decline", "Declining…"],
  approveForSession: ["Allow for this task", "Allowing…"],
  approve: ["Approve once", "Approving…"],
};

function approvalWarning(approval: PermissionApproval) {
  const folders = approval.grantPaths?.length ? ", and later turns of this task can write the folders listed under Allow for this task"
    : approval.network ? `, and later turns of this task can reach ${approval.network === "Network access" ? "the network" : approval.network}` : "";
  const session = approval.choices?.includes("approveForSession")
    ? ` Allow for this task also covers similar requests until Orchestra restarts${folders}.` : "";
  if (approval.kind === "fileChange") return "Approving lets the agent apply these file changes outside its current write access." + session;
  if (approval.kind === "permissions") return "Approving extends the agent’s sandbox with the access listed below." + session;
  if (approval.network && approval.summary) return `Approving lets this task’s commands reach ${approval.network}.` + session;
  // Codex asks about commands only when they need to leave the sandbox; Claude says so in its headline.
  if (!approval.summary || /outside the sandbox/.test(approval.summary)) {
    return "Approving runs this command outside the sandbox with your local account’s access." + session;
  }
  return "Approving lets the agent run this command." + session;
}

function PathList({ paths }: { paths: string[] }) {
  return <>{paths.map((path) => <code key={path} className="chat-command-approval-path">{path}</code>)}</>;
}

export function CommandApprovalCard({ approval, requestId, blocked, onResolve, context }: {
  approval: PermissionApproval;
  requestId: string;
  /** What the agent said about this request, when the request itself did not record it. */
  context?: string;
  blocked: boolean;
  onResolve?: ResolveCommandApproval;
}) {
  const [submitting, setSubmitting] = useState<ApprovalChoice>();
  const [error, setError] = useState("");
  // Entries saved before choices were recorded offered a single approval and a decline.
  const choices = (["decline", "approveForSession", "approve"] as const)
    .filter((choice) => (approval.choices ?? ["approve", "decline"]).includes(choice));

  async function resolve(decision: ApprovalChoice) {
    if (approval.status !== "pending" || blocked || !onResolve || submitting) return;
    setSubmitting(decision);
    setError("");
    try {
      await onResolve(requestId, decision);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not resolve this approval.");
      setSubmitting(undefined);
    }
  }

  return (
    <div className="chat-command-approval">
      {approval.status === "pending" && <p className="chat-command-approval-warning">{approvalWarning(approval)}</p>}
      <dl>
        {approval.status === "pending" && (approval.context ?? context) &&
          <div><dt>What the agent was doing</dt><dd className="chat-command-approval-context">{approval.context ?? context}</dd></div>}
        {approval.reason && <div><dt>Why you’re asked</dt><dd>{approval.reason}</dd></div>}
        {approval.requestedBy && <div><dt>Asked by</dt><dd>{approval.requestedBy}</dd></div>}
        {approval.command && !(approval.network && approval.summary) && <div><dt>Command</dt><dd><code>{approval.command}</code></dd></div>}
        {approval.files && <div><dt>Files</dt><dd><PathList paths={approval.files} /></dd></div>}
        {approval.writePaths && <div><dt>Write access</dt><dd><PathList paths={approval.writePaths} /></dd></div>}
        {approval.readPaths && <div><dt>Read access</dt><dd><PathList paths={approval.readPaths} /></dd></div>}
        {approval.network && <div><dt>Network</dt><dd>{approval.network}</dd></div>}
        {approval.grantPaths && approval.status === "pending" && <div><dt>Allow for this task</dt><dd><PathList paths={approval.grantPaths} /></dd></div>}
        {approval.cwd && !(approval.network && approval.summary) && <div><dt>Runs in</dt><dd><code>{approval.cwd}</code></dd></div>}
      </dl>
      {approval.status === "pending" && onResolve && (
        <>
          {approval.declineStopsTurn && <p className="chat-command-approval-note">Declining stops this turn so you can reply with other instructions.</p>}
          <div className="chat-command-approval-actions">
            {choices.map((choice) => (
              <button key={choice} type="button" className="chat-steer" disabled={blocked || !!submitting}
                onClick={() => void resolve(choice)}>{approvalChoiceLabels[choice][submitting === choice ? 1 : 0]}</button>
            ))}
          </div>
          {error && <p className="chat-error" role="alert">{error}</p>}
        </>
      )}
    </div>
  );
}

/** Some providers send the agent's explanation just after its request; a pending card shows it once it arrives. */
export function laterReply(messages: WorkspaceMessage[], request: WorkspaceMessage) {
  for (const entry of messages.slice(messages.indexOf(request) + 1)) {
    if (entry.role === "user") return undefined;
    if (entry.role === "assistant" && entry.text.trim()) {
      const text = entry.text.trim();
      return text.length > 600 ? `${text.slice(0, 599).trimEnd()}…` : text;
    }
  }
  return undefined;
}
