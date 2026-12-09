import { useEffect, useRef, useState } from "react";

type LifecycleAction = "archive" | "restore" | "delete";

type TaskLifecycleDialogProps = {
  action: LifecycleAction | undefined;
  agentName: string | undefined;
  affectedCount: number;
  hasRunning: boolean;
  connected: boolean;
  /** The orchestrator chat: archiving it starts a new one, and deleting it leaves the panel ready for a new one. */
  orchestrator?: boolean;
  onDismiss: () => void;
  onConfirm: () => Promise<void>;
};

export function TaskLifecycleDialog({ action, agentName, affectedCount, hasRunning, connected, orchestrator, onDismiss, onConfirm }: TaskLifecycleDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (action) {
      dialog.current?.showModal();
    } else {
      dialog.current?.close();
      setError("");
    }
  }, [action]);

  async function confirm() {
    if (!action || pending) return;
    setPending(true);
    setError("");
    try {
      await onConfirm();
      onDismiss();
    } catch (error) {
      setError(error instanceof Error ? error.message : "The action could not be completed.");
    } finally {
      setPending(false);
    }
  }

  return <dialog ref={dialog} className="sw-lifecycle-dialog" aria-labelledby="lifecycle-heading" onCancel={(event) => {
    if (pending) event.preventDefault();
    else onDismiss();
  }}>
    {orchestrator && action !== "restore" ? <>
      <h2 id="lifecycle-heading">{action === "delete" ? "Delete the orchestrator chat?" : hasRunning ? "Stop and start a new orchestrator chat?" : "Start a new orchestrator chat?"}</h2>
      {action === "delete"
        ? <p>Its conversation{affectedCount > 1 ? ` and its ${affectedCount - 1} subagent${affectedCount === 2 ? "" : "s"}` : ""} will be permanently removed. Project files, branches, and worktrees stay on disk.</p>
        : <p>{hasRunning ? "Its running work stops first. " : ""}This conversation moves to Archived, where you can still read it.</p>}
      <p>Your next message in the orchestrator panel starts a new chat.</p>
    </> : <>
      <h2 id="lifecycle-heading">{action === "delete" ? "Delete permanently?" : action === "restore" ? "Restore agents?" : hasRunning ? "Stop and archive?" : "Archive agents?"}</h2>
      <p>{agentName}</p>
      <p>{affectedCount} agent{affectedCount === 1 ? "" : "s"} in the selected subtree, including all descendants.</p>
      {action === "delete" ? <p>Their Orchestra records, conversations, and reports will be permanently removed. Project files, branches, and worktrees stay on disk.</p>
        : action === "restore" ? <p>Return this subtree to the active sessions. Any archived ancestors it needs will also be restored. Queued work stays paused.</p>
        : <p>{hasRunning ? "Running work must stop before these agents are hidden. " : ""}Conversations and reports remain available in Archived.</p>}
    </>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" autoFocus disabled={pending} onClick={onDismiss}>Cancel</button>
      <button type="button" disabled={!connected || pending || agentName === undefined} onClick={() => void confirm()}>
        {pending ? "Please wait…" : action === "delete" ? "Delete permanently" : action === "restore" ? "Restore"
          : orchestrator ? (hasRunning ? "Stop and start new" : "Start new chat") : hasRunning ? "Stop and archive" : "Archive"}
      </button>
    </footer>
  </dialog>;
}
