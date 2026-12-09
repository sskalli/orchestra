// Parts of one chat message: its labels, its rendered text, its action row and the in-place editor.
import { memo, useLayoutEffect, useRef } from "react";
import { LuCornerDownRight, LuPencil, LuTrash2 } from "react-icons/lu";
import { CopyButton } from "./copy-button.tsx";
import { ChatMarkdown } from "./workspace-markdown.tsx";
import { AttachmentPills, useFileDrop } from "./workspace-file-drop.tsx";
import type { AttachedFile } from "./workspace-file-drop.tsx";
import type { SystemMessageKind, WorkspaceMessage } from "./workspace-types.ts";

export const systemMessageLabels: Record<SystemMessageKind, string> = {
  error: "Error",
  action: "Action required",
  warning: "Warning",
  notice: "Notice",
  success: "Success",
  git: "Git",
};

const messageTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** A finished agent reply without visible text, such as one a provider saved before a tool call. */
export function isBlankReply(message: WorkspaceMessage) {
  return message.role === "assistant" && message.state !== "streaming" && !message.text.trim();
}

// Snapshots replace every message object, so unchanged text skips Markdown parsing, which is slow for long pastes.
export const MessageMarkdown = memo(ChatMarkdown);

export function MessageActions({ message, onRetry, retrying, retryDisabled, onEdit, editDisabledReason, onDelete, onSteer, steering }: {
  message: WorkspaceMessage; onRetry?: () => void; retrying?: boolean; retryDisabled?: boolean;
  onEdit?: () => void; editDisabledReason?: string; onDelete?: () => void; onSteer?: () => void; steering?: boolean;
}) {
  const time = message.createdAt === undefined ? undefined : new Date(message.createdAt);
  const editLabel = editDisabledReason ?? "Edit message";
  return (
    <footer className={`chat-message-actions${onRetry ? " chat-message-actions--retry" : ""}`}>
      {onRetry && <button type="button" className="chat-steer" disabled={retryDisabled || retrying}
        onClick={onRetry}>{retrying ? "Retrying…" : "Retry"}</button>}
      {time && Number.isFinite(time.getTime()) &&
        <time dateTime={time.toISOString()} title={time.toLocaleString()}>{messageTime.format(time)}</time>}
      {onEdit && <button type="button" className="chat-icon-button" aria-label={editLabel} title={editLabel}
        aria-disabled={Boolean(editDisabledReason)} onClick={() => { if (!editDisabledReason) onEdit(); }}>
        <LuPencil aria-hidden="true" />
      </button>}
      {onSteer && <button type="button" className="chat-icon-button" aria-label="Send now into the current turn"
        title="Send now into the current turn" disabled={steering} onClick={onSteer}>
        <LuCornerDownRight aria-hidden="true" />
      </button>}
      {onDelete && <button type="button" className="chat-icon-button" aria-label="Delete queued message" title="Delete queued message"
        onClick={onDelete}>
        <LuTrash2 aria-hidden="true" />
      </button>}
      <CopyButton text={message.commandApproval?.command ?? message.text} label="Copy message" />
    </footer>
  );
}

/** Edits a sent message in place. Enter sends, Shift+Enter adds a line, and Escape cancels. Files can be dropped on it. */
export function MessageEditor({ value, saving, error, onChange, onSave, onCancel, onError }: {
  value: string; saving?: boolean; error?: string;
  onChange: (text: string) => void; onSave: (files: AttachedFile[]) => void; onCancel: () => void; onError: (message: string) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const drop = useFileDrop({ disabled: saving, onError });
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  const save = () => onSave(drop.files);
  const cancel = () => {
    drop.discard();
    onCancel();
  };
  return (
    <div className="chat-message-editor" {...drop.dropProps}>
      <textarea ref={input} aria-label="Edit message" value={value} readOnly={saving}
        rows={Math.min(12, Math.max(2, value.split("\n").length))}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!saving) cancel();
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            save();
          }
        }} />
      <p className="chat-message-editor-note">Sending rewinds the chat to this message. File changes stay.</p>
      {error && <p className="chat-error" role="alert">{error}</p>}
      <div className="chat-message-editor-footer">
        <AttachmentPills files={drop.files} uploading={drop.uploading} onRemove={drop.remove} disabled={saving} />
        <div className="chat-message-editor-actions">
          <button type="button" className="chat-steer" disabled={saving} onClick={cancel}>Cancel</button>
          <button type="button" className="chat-steer" disabled={saving || (!value.trim() && !drop.files.length)} onClick={save}>
            {saving ? "Sending…" : "Send edit"}
          </button>
        </div>
      </div>
    </div>
  );
}
