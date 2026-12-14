// The chat's header: the task's name and status, renaming, and the More actions menu.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { LuEllipsis } from "react-icons/lu";
import type { AgentStatus, WorkspaceAgent } from "../../../shared/types.ts";

export function ChatHeader({ agent, displayName, status, tone, archived, headerActions, onRename, onLifecycle, lifecycleLabels, onClose, onClearChat }: {
  agent: WorkspaceAgent;
  displayName: string;
  /** The status shown next to the name. */
  status: string;
  tone: AgentStatus;
  archived: boolean;
  headerActions?: ReactNode;
  onRename?: (name: string) => Promise<void>;
  onLifecycle?: (action: "archive" | "restore" | "delete") => void;
  lifecycleLabels?: { archive: string; delete: string };
  onClose?: () => void;
  /** Hides the messages that need no answer from the user. */
  onClearChat: () => void;
}) {
  const actions = useRef<HTMLDivElement>(null);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const actionsId = useId();
  const [actionsOpen, setActionsOpen] = useState(false);
  useEffect(() => {
    if (!actionsOpen) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !actions.current?.contains(event.target)) setActionsOpen(false);
    };
    const dismissWithEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setActionsOpen(false);
      actionsButton.current?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("click", dismissOutside, true);
    window.addEventListener("keydown", dismissWithEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("click", dismissOutside, true);
      window.removeEventListener("keydown", dismissWithEscape, true);
    };
  }, [actionsOpen]);
  const title = useRef<HTMLHeadingElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const renameErrorId = useId();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [renameError, setRenameError] = useState("");
  const [renaming, setRenaming] = useState(false);

  const editingName = nameDraft !== null;
  useLayoutEffect(() => {
    if (editingName) {
      renameInput.current?.focus();
      renameInput.current?.select();
    }
  }, [editingName]);

  function closeRename() {
    setNameDraft(null);
    setRenameError("");
    requestAnimationFrame(() => title.current?.focus());
  }

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = nameDraft?.trim();
    if (!onRename || !name || renaming || agent.lifecycleBusy) return;
    setRenaming(true);
    setRenameError("");
    try {
      await onRename(name);
      closeRename();
    } catch (failure) {
      const detail = failure instanceof Error ? failure.message : "The task could not be renamed.";
      setRenameError(detail === "Invalid workspace command"
        ? "Restart Orchestra to load the server version that supports renaming."
        : detail);
      renameInput.current?.focus();
    } finally {
      setRenaming(false);
    }
  }

  return (
    <header className="chat-header">
      <div className="chat-header-copy">
        {nameDraft !== null ? (
          <form className="chat-rename" onSubmit={rename} onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.stopPropagation();
            if (!renaming) closeRename();
          }}>
            <input ref={renameInput} aria-label="Agent name" value={nameDraft} maxLength={60} required
              aria-invalid={Boolean(renameError)} aria-describedby={renameError ? renameErrorId : undefined}
              readOnly={renaming} onChange={(event) => {
                setNameDraft(event.target.value);
                setRenameError("");
              }} />
            <button type="submit" disabled={!nameDraft.trim() || renaming || agent.lifecycleBusy}>Save</button>
            <button type="button" disabled={renaming} onClick={closeRename}>Cancel</button>
            {renameError && <span className="chat-rename-error" id={renameErrorId} role="alert">{renameError}</span>}
          </form>
        ) : <>
          <h2 ref={title} className="chat-agent-title" tabIndex={-1}>
            <span className="chat-agent-name">{displayName}</span>
            <span className="chat-agent-divider" aria-hidden="true">|</span>
            <span className="chat-agent-status" data-status={tone}>{status.toLowerCase()}</span>
          </h2>
        </>}
      </div>
      {headerActions}
      <div ref={actions} className="chat-lifecycle-menu">
        <button ref={actionsButton} className="interface-icon-button" type="button" aria-label="More actions"
          title="More actions" aria-expanded={actionsOpen} aria-controls={actionsId}
          onClick={() => setActionsOpen((open) => !open)}>
          <LuEllipsis aria-hidden="true" strokeWidth={1.5} />
        </button>
        <div id={actionsId} hidden={!actionsOpen}>
          {onRename && <button type="button" disabled={agent.lifecycleBusy || editingName} onClick={() => {
            setActionsOpen(false);
            setNameDraft(agent.name);
          }}>Rename</button>}
          <button type="button" onClick={() => {
            setActionsOpen(false);
            actionsButton.current?.focus();
            onClearChat();
          }}>Clear chat</button>
          {onLifecycle && <>
            <button type="button" disabled={agent.lifecycleBusy} onClick={() => {
              setActionsOpen(false);
              onLifecycle(archived ? "restore" : "archive");
            }}>{archived ? "Restore" : lifecycleLabels?.archive ?? "Archive task"}</button>
            <button type="button" disabled={agent.lifecycleBusy} onClick={() => {
              setActionsOpen(false);
              onLifecycle("delete");
            }}>{lifecycleLabels?.delete ?? "Delete permanently…"}</button>
          </>}
        </div>
      </div>
      {onClose && <button className="chat-icon-button" type="button" onClick={onClose}
        aria-label="Close conversation" title="Close conversation">
        <span aria-hidden="true">×</span>
      </button>}
    </header>
  );
}
