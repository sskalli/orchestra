import { OrbitSpinner } from "./workspace-orbit-spinner.tsx";
import { needsUserInput } from "./workspace-status.ts";
import { agentAppearance, agentPalette, taskColor } from "./workspace-agent-appearance.ts";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { LuArrowUp, LuEllipsis, LuPencil, LuSquare, LuTrash2 } from "react-icons/lu";
import { CopyButton } from "./copy-button.tsx";
import { ChatMarkdown, InlineCodeCopy } from "./workspace-markdown.tsx";
import { useComposerAssist } from "./workspace-composer.tsx";
import { AttachmentPills, useFileDrop, withAttachments } from "./workspace-file-drop.tsx";
import type { AttachedFile } from "./workspace-file-drop.tsx";
import type { ApprovalChoice, PermissionApproval, SystemMessageKind, WorkspaceAgent, WorkspaceMessage } from "./workspace-runtime.ts";
import { messageLengthProblem, OrderedSends, restoredDraft, retryableMessageId } from "./workspace-chat-recovery.ts";

import "./workspace-chat.css";

type ChatAgent = WorkspaceAgent;
type RepositoryScope = { id: string; path?: string };
type ResolveCommandApproval = (requestId: string, decision: ApprovalChoice) => Promise<void>;

type ChatProps = {
  agent: ChatAgent;
  projectLabel?: string;
  repositoryScope?: RepositoryScope[];
  modelLabel?: string;
  /** The model and effort picker, shown first in the composer toolbar. */
  modelPicker?: ReactNode;
  usageLabel?: string;
  draft: string;
  composerHeight?: number;
  onComposerHeightChange: (height: number) => void;
  onDraftInput: (text: string) => void;
  onDraftChange: (text: string) => void;
  /** Puts unsent texts back in front of the task's stored draft after this chat has closed. */
  onDraftRestore?: (unsent: string[]) => void;
  onSend: (text: string) => Promise<void> | void;
  onSteer?: (text: string) => Promise<void> | void;
  /** Rewinds the conversation to before a sent message and sends the edited text in its place. */
  onEditMessage?: (messageId: string, text: string) => Promise<void>;
  /** Removes a message that is still waiting in the queue. */
  onDeleteQueuedMessage?: (messageId: string) => Promise<void>;
  /** Sets the node and chat color; null goes back to the default. */
  onColorChange?: (color: string | null) => Promise<void>;
  onCancel?: () => Promise<void>;
  onResolveCommandApproval?: ResolveCommandApproval;
  /** Clears a pending product question by hand. */
  onResolveProductQuestion?: (questionId: string) => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  onClose: () => void;
  onOpenAgent?: (id: string) => void;
  onRename?: (name: string) => Promise<void>;
  onLifecycle?: (action: "archive" | "restore" | "delete") => void;
  /** Extra header controls shown before More actions. */
  headerActions?: ReactNode;
  disabled?: boolean;
  disabledReason?: string;
  /** A provider problem that does not block sending, such as a usage limit. */
  providerNotice?: string;
  focusMessageId?: string;
  focusRequest?: number;
};

const statusLabels = {
  idle: "Idle",
  working: "Working",
  attention: "Needs attention",
  done: "Complete",
  error: "Failed",
  notice: "Update available",
};

const systemMessageLabels: Record<SystemMessageKind, string> = {
  error: "Error",
  action: "Action required",
  warning: "Warning",
  notice: "Notice",
  success: "Success",
  git: "Git",
};

const messageTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const commandApprovalLabels: Record<PermissionApproval["status"], string> = {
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

/** A finished agent reply without visible text, such as one a provider saved before a tool call. */
function isBlankReply(message: WorkspaceMessage) {
  return message.role === "assistant" && message.state !== "streaming" && !message.text.trim();
}

function approvalWarning(approval: PermissionApproval) {
  const folders = approval.grantPaths?.length ? ", and later turns of this task can write the folders listed under Allow for this task" : "";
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

function CommandApprovalCard({ approval, requestId, blocked, onResolve, context }: {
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

/** Swatches and a custom color for the agent's node. Main chats can go back to the default green. */
function ColorChoice({ color, defaultColor, onChange }: { color: string; defaultColor?: string; onChange: (color: string | null) => void }) {
  const swatches = defaultColor ? [defaultColor, ...agentPalette] : agentPalette;
  const custom = useRef<HTMLInputElement>(null);
  const change = useRef(onChange);
  change.current = onChange;
  // The native change event fires once the picker closes, not for every step while dragging.
  useEffect(() => {
    const input = custom.current;
    const commit = () => { if (input) change.current(input.value); };
    input?.addEventListener("change", commit);
    return () => input?.removeEventListener("change", commit);
  }, []);
  useEffect(() => { if (custom.current) custom.current.value = color; }, [color]);
  return (
    <div className="chat-color-choice" role="group" aria-label="Color">
      <span>Color</span>
      <div>
        {swatches.map((swatch) => (
          <button key={swatch} type="button" className="chat-color-swatch" style={{ background: swatch }}
            aria-label={swatch === defaultColor ? "Default green" : `Color ${swatch}`} aria-pressed={swatch === color}
            onClick={() => onChange(swatch === defaultColor ? null : swatch)} />
        ))}
        <label className="chat-color-custom" title="Custom color">
          <input ref={custom} type="color" aria-label="Custom color" defaultValue={color} />
        </label>
      </div>
    </div>
  );
}

/** Some providers send the agent's explanation just after its request; a pending card shows it once it arrives. */
function laterReply(messages: WorkspaceMessage[], request: WorkspaceMessage) {
  for (const entry of messages.slice(messages.indexOf(request) + 1)) {
    if (entry.role === "user") return undefined;
    if (entry.role === "assistant" && entry.text.trim()) {
      const text = entry.text.trim();
      return text.length > 600 ? `${text.slice(0, 599).trimEnd()}…` : text;
    }
  }
  return undefined;
}

// Snapshots replace every message object, so unchanged text skips Markdown parsing, which is slow for long pastes.
const MessageMarkdown = memo(ChatMarkdown);

function MessageActions({ message, onRetry, retrying, retryDisabled, onEdit, editDisabledReason, onDelete }: {
  message: WorkspaceMessage; onRetry?: () => void; retrying?: boolean; retryDisabled?: boolean;
  onEdit?: () => void; editDisabledReason?: string; onDelete?: () => void;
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
      {onDelete && <button type="button" className="chat-icon-button" aria-label="Delete queued message" title="Delete queued message"
        onClick={onDelete}>
        <LuTrash2 aria-hidden="true" />
      </button>}
      <CopyButton text={message.commandApproval?.command ?? message.text} label="Copy message" />
    </footer>
  );
}

/** Edits a sent message in place. Enter sends, Shift+Enter adds a line, and Escape cancels. Files can be dropped on it. */
function MessageEditor({ value, saving, error, onChange, onSave, onCancel, onError }: {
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

function Conversation({
  agent, projectLabel, repositoryScope, modelLabel, usageLabel, draft: initialDraft, composerHeight, onComposerHeightChange, onDraftInput, onDraftChange, onDraftRestore, onSend, onSteer, onEditMessage, onDeleteQueuedMessage, onColorChange, onCancel, onResumeQueue, onClose,
  disabled, disabledReason, providerNotice, focusMessageId, focusRequest, onOpenAgent, onLifecycle, onRename, onResolveCommandApproval, onResolveProductQuestion, modelPicker, headerActions,
}: ChatProps) {
  const transcript = useRef<HTMLDivElement>(null);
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
  const [hiddenMessages, setHiddenMessages] = useState<Set<string>>(() => new Set());
  useLayoutEffect(() => {
    if (!focusMessageId) return;
    setHiddenMessages((previous) => {
      if (!previous.has(focusMessageId)) return previous;
      const next = new Set(previous);
      next.delete(focusMessageId);
      return next;
    });
  }, [focusMessageId, focusRequest]);
  const chat = useRef<HTMLElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const composerId = useId();
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const composerBox = useRef<HTMLDivElement>(null);
  const resizeDrag = useRef<{ pointerId: number; start: number; height: number } | null>(null);
  const resizeFrame = useRef<number | null>(null);
  const pendingHeight = useRef<number | null>(null);
  const composerLimits = useRef({ min: 0, max: 0 });
  const messages = useRef(new Map<string, HTMLElement>());
  const pinToBottom = useRef(true);
  // Images and diagrams grow after they load; keep a pinned transcript at the bottom when any message resizes.
  const messageResizes = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (pinToBottom.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
    });
    messageResizes.current = observer;
    for (const element of messages.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      messageResizes.current = null;
    };
  }, []);
  // One stable ref callback per message, so re-rendering a streaming message does not re-register every article.
  const messageRefs = useRef(new Map<string, (element: HTMLElement | null) => void>());
  function messageRef(id: string) {
    let callback = messageRefs.current.get(id);
    if (!callback) {
      callback = (element) => {
        const previous = messages.current.get(id);
        if (previous && previous !== element) messageResizes.current?.unobserve(previous);
        if (element) {
          messages.current.set(id, element);
          messageResizes.current?.observe(element);
        } else {
          messages.current.delete(id);
          messageRefs.current.delete(id);
        }
      };
      messageRefs.current.set(id, callback);
    }
    return callback;
  }
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [draft, setDraft] = useState(initialDraft);
  const draftRef = useRef(initialDraft);
  const draftRevision = useRef(0);
  const draftChangeRef = useRef(onDraftChange);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  draftChangeRef.current = onDraftChange;
  const [steerEnabled, setSteerEnabled] = useState(false);
  const [pendingSends, setPendingSends] = useState(0);
  const sends = useRef(new OrderedSends());
  const [retrying, setRetrying] = useState(false);
  const [retriedId, setRetriedId] = useState<string>();
  const retriedRef = useRef<string>(undefined);
  const [cancelling, setCancelling] = useState(false);
  const [resumingQueue, setResumingQueue] = useState(false);
  const [error, setError] = useState("");
  const { displayName, color: agentColor } = agentAppearance(agent, !agent.parentId);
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

  const recipient = `${projectLabel ? `${projectLabel} / ` : ""}${displayName}`;
  const archived = agent.archivedAt !== undefined;
  const blocked = Boolean(disabled || archived || agent.lifecycleBusy || agent.nativeChild);
  const sending = pendingSends > 0;
  const assist = useComposerAssist({ textarea: composerInput, anchor: composerBox, value: draft,
    projectIds: repositoryScope?.map(({ id }) => id) ?? [], disabled: Boolean(agent.lifecycleBusy) });
  const drop = useFileDrop({ disabled: blocked || Boolean(agent.lifecycleBusy), onError: setError, scope: `chat:${agent.id}` });
  const readyToSend = !blocked && (Boolean(draft.trim()) || drop.files.length > 0);
  const hasFocusMessage = agent.messages.some((message) => message.id === focusMessageId);
  const shownInConversation = (detail: string) => agent.messages.some((message) =>
    message.role === "system" && Boolean(message.text) && (message.text.includes(detail) || detail.includes(message.text)));

  function flushDraft() {
    if (draftTimer.current === undefined) return;
    clearTimeout(draftTimer.current);
    draftTimer.current = undefined;
    draftChangeRef.current(draftRef.current);
  }

  function updateDraft(value: string) {
    draftRef.current = value;
    draftRevision.current += 1;
    onDraftInput(value);
    setDraft(value);
    if (draftTimer.current !== undefined) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      draftTimer.current = undefined;
      draftChangeRef.current(draftRef.current);
    }, 250);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flushDraft();
    };
  }, []);

  useEffect(() => {
    if (draftTimer.current === undefined && draftRef.current !== initialDraft) {
      draftRef.current = initialDraft;
      setDraft(initialDraft);
    }
  }, [initialDraft]);

  function composerBounds() {
    const height = chat.current?.clientHeight ?? 0;
    const header = chat.current?.querySelector<HTMLElement>(".chat-header")?.offsetHeight ?? 51;
    const max = Math.max(0, Math.min(height * 0.65, height - header - 64));
    return { min: Math.min(136, max), max };
  }

  function updateDivider() {
    const element = divider.current;
    const height = composer.current?.getBoundingClientRect().height;
    if (!element || height === undefined) return;
    const { min, max } = composerBounds();
    composerLimits.current = { min, max };
    element.setAttribute("aria-valuemin", String(Math.round(min)));
    element.setAttribute("aria-valuemax", String(Math.round(max)));
    element.setAttribute("aria-valuenow", String(Math.round(Math.max(min, Math.min(max, height)))));
  }

  useEffect(() => {
    const container = chat.current;
    const form = composer.current;
    if (!container || !form) return;
    const observer = new ResizeObserver(() => {
      updateDivider();
      if (pinToBottom.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
    });
    observer.observe(container);
    observer.observe(form);
    updateDivider();
    return () => {
      observer.disconnect();
      if (resizeFrame.current !== null) cancelAnimationFrame(resizeFrame.current);
    };
  }, [archived]);

  function applyComposerHeight() {
    if (resizeFrame.current !== null) cancelAnimationFrame(resizeFrame.current);
    resizeFrame.current = null;
    if (pendingHeight.current === null || !composer.current) return;
    composer.current.style.height = `${pendingHeight.current}px`;
    divider.current?.setAttribute("aria-valuenow", String(pendingHeight.current));
  }

  function setComposerHeight(height: number) {
    const { min, max } = composerLimits.current;
    pendingHeight.current = Math.round(Math.max(min, Math.min(max, height)));
    if (resizeFrame.current === null) resizeFrame.current = requestAnimationFrame(applyComposerHeight);
  }

  function startComposerResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !composer.current) return;
    event.preventDefault();
    event.currentTarget.focus();
    composerLimits.current = composerBounds();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeDrag.current = { pointerId: event.pointerId, start: event.clientY, height: composer.current.getBoundingClientRect().height };
  }

  function moveComposerResize(event: PointerEvent<HTMLDivElement>) {
    const drag = resizeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setComposerHeight(drag.height + drag.start - event.clientY);
  }

  function endComposerResize(event: PointerEvent<HTMLDivElement>) {
    if (resizeDrag.current?.pointerId !== event.pointerId) return;
    applyComposerHeight();
    resizeDrag.current = null;
    if (pendingHeight.current !== null) onComposerHeightChange(pendingHeight.current);
    pendingHeight.current = null;
  }

  function composerResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    const direction = event.key === "ArrowUp" || event.key === "PageUp" ? 1
      : event.key === "ArrowDown" || event.key === "PageDown" ? -1 : 0;
    if (!direction && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    if (resizeDrag.current) return;
    const { min, max } = composerBounds();
    composerLimits.current = { min, max };
    const current = pendingHeight.current ?? composer.current?.getBoundingClientRect().height ?? min;
    const step = event.key.startsWith("Page") ? 32 : 8;
    setComposerHeight(event.key === "Home" ? min : event.key === "End" ? max : current + direction * step);
    applyComposerHeight();
    if (pendingHeight.current !== null) onComposerHeightChange(pendingHeight.current);
    pendingHeight.current = null;
  }

  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && pinToBottom.current) {
      element.scrollTop = element.scrollHeight;
      setShowJumpToLatest(false);
    }
  }, [agent.messages]);

  const lastScrollTop = useRef(0);
  function syncPinState(element: HTMLDivElement) {
    // Scroll events arrive a frame late, so content that grew meanwhile (images, diagrams) must not read as scrolling up.
    const movedUp = element.scrollTop < lastScrollTop.current - 1;
    lastScrollTop.current = element.scrollTop;
    const pinned = element.scrollHeight - element.scrollTop - element.clientHeight < 36 || (pinToBottom.current && !movedUp);
    pinToBottom.current = pinned;
    setShowJumpToLatest(!pinned);
  }

  function scrollToLatest() {
    const element = transcript.current;
    if (!element) return;
    pinToBottom.current = true;
    element.scrollTop = element.scrollHeight;
    setShowJumpToLatest(false);
  }

  useLayoutEffect(() => {
    if (!focusMessageId) return;
    const message = messages.current.get(focusMessageId);
    const element = transcript.current;
    if (!message || !element) return;
    pinToBottom.current = false;
    setShowJumpToLatest(true);
    message.focus({ preventScroll: true });
    const viewport = element.getBoundingClientRect();
    const target = message.getBoundingClientRect();
    if (target.top < viewport.top) element.scrollTop += target.top - viewport.top;
    else if (target.bottom > viewport.bottom) element.scrollTop += target.bottom - viewport.bottom;
  }, [focusMessageId, focusRequest, hasFocusMessage, hiddenMessages]);

  async function send(action: (text: string) => Promise<void> | void) {
    if (!readyToSend) return;
    const submitted = withAttachments(draftRef.current, drop.files);
    const tooLong = messageLengthProblem(submitted.trim());
    if (tooLong) {
      setError(tooLong);
      return;
    }
    drop.clear();
    // Clear exactly the submitted text now, so typing during the request starts a new message.
    // Sends run in order; a failure cancels later ones and puts every unsent text back in order.
    updateDraft("");
    flushDraft();
    setPendingSends((count) => count + 1);
    setError("");
    const outcome = await sends.current.run(submitted, action);
    setPendingSends((count) => count - 1);
    if (outcome.sent) {
      pinToBottom.current = true;
      const element = transcript.current;
      if (element) element.scrollTop = element.scrollHeight;
      return;
    }
    if (!outcome.restore.length) return;
    if (!mounted.current) {
      // Another chat may own the composer now; merge into the stored draft instead of replacing it.
      onDraftRestore?.(outcome.restore);
      return;
    }
    updateDraft(restoredDraft(outcome.restore, draftRef.current));
    flushDraft();
    const failure = outcome.error;
    setError(failure instanceof Error ? failure.message : "Message could not be sent.");
  }

  const steerAction = steerEnabled && agent.canSteer ? onSteer : undefined;
  const retryId = retryableMessageId(agent.messages);
  // A retried message stays disabled until the resent message replaces it as the latest one.
  const retryDisabled = blocked || sending || retrying || retryId === retriedId || Boolean(agent.canCancel) ||
    agent.queueDepth > 0 || agent.status === "working";

  // Resends the failed message's text as a new message. The draft is left untouched.
  const retry = useCallback(async (id: string, text: string) => {
    // The ref also stops clicks that arrive before React re-renders the disabled button.
    if (retryDisabled || retriedRef.current === id) return;
    retriedRef.current = id;
    setRetrying(true);
    setRetriedId(id);
    setError("");
    try {
      await onSend(text);
    } catch (failure) {
      retriedRef.current = undefined;
      setRetriedId(undefined);
      setError(failure instanceof Error ? failure.message : "Message could not be sent.");
    } finally {
      if (mounted.current) setRetrying(false);
    }
  }, [onSend, retryDisabled]);

  const [editing, setEditing] = useState<{ id: string; text: string; saving?: boolean; error?: string }>();
  const editDisabledReason = sending || retrying || agent.status === "working" || agent.canCancel || agent.queueDepth > 0
    ? "Wait for the agent to finish and the queue to empty before editing" : undefined;

  const saveEdit = useCallback(async (files: AttachedFile[]) => {
    if (!editing || editing.saving || !onEditMessage) return;
    const text = withAttachments(editing.text.trim(), files);
    if (!text) return;
    const tooLong = messageLengthProblem(text);
    if (tooLong) {
      setEditing({ ...editing, error: tooLong });
      return;
    }
    setEditing({ ...editing, saving: true, error: undefined });
    try {
      await onEditMessage(editing.id, text);
      pinToBottom.current = true;
      if (mounted.current) setEditing(undefined);
    } catch (failure) {
      if (mounted.current) setEditing((current) => current && { ...current, saving: false,
        error: failure instanceof Error ? failure.message : "The message could not be edited." });
    }
  }, [editing, onEditMessage]);

  const deleteQueued = useCallback(async (messageId: string) => {
    if (!onDeleteQueuedMessage) return;
    setError("");
    try {
      await onDeleteQueuedMessage(messageId);
      if (mounted.current) setEditing((current) => current?.id === messageId ? undefined : current);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : "The queued message could not be deleted.");
    }
  }, [onDeleteQueuedMessage]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!showWorkingIndicator) void send(onSend);
  }

  async function resumeQueue() {
    if (!onResumeQueue || resumingQueue || blocked) return;
    setResumingQueue(true);
    setError("");
    try {
      await onResumeQueue();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Queue could not be resumed.");
    } finally {
      setResumingQueue(false);
    }
  }

  async function cancelTurn() {
    if (!onCancel || !agent.canCancel || cancelling || blocked) return;
    setCancelling(true);
    setError("");
    try {
      await onCancel();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The current turn could not be stopped.");
    } finally {
      setCancelling(false);
    }
  }

  function handleComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (assist.handleKey(event)) return;
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send(steerAction ?? onSend);
  }

  const [resolvingQuestion, setResolvingQuestion] = useState<string>();
  const resolveQuestion = useCallback(async (questionId: string) => {
    if (!onResolveProductQuestion || blocked) return;
    setResolvingQuestion(questionId);
    setError("");
    try {
      await onResolveProductQuestion(questionId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not resolve the question.");
    } finally {
      setResolvingQuestion(undefined);
    }
  }, [blocked, onResolveProductQuestion]);

  const messageElements = useMemo(() => agent.messages.filter((message) =>
    needsUserInput(message) || (!hiddenMessages.has(message.id) && !isBlankReply(message))).map((message) => {
          const sender = message.role === "user" ? "USER" : message.role === "system" ? "SYSTEM" : "COMPUTER";
          const { productQuestion, commandApproval } = message;
          const resolved = (productQuestion && productQuestion.status !== "pending") ||
            (commandApproval && commandApproval.status !== "pending");
          const systemKind = message.role === "system"
            ? resolved ? "notice" : commandApproval ? "action" : message.kind
            : undefined;
          return (
            <article key={message.id} tabIndex={-1} className={`chat-message chat-message--${message.role}${systemKind ? ` chat-message--${systemKind}` : ""}`}
              ref={messageRef(message.id)}>
              <div className="chat-message-content">
                <div className="chat-message-header">
                  <strong><span aria-hidden="true">&gt; </span>{sender}:</strong>
                  {productQuestion ? (
                    <span className="chat-message-state">{productQuestion.status === "pending" ? "Question awaiting answer"
                      : productQuestion.status === "resolved" ? "Question resolved" : "Question answered"}</span>
                  ) : commandApproval ? <span className="chat-message-state">{commandApprovalLabels[commandApproval.status]}</span>
                    : systemKind ? <span className="chat-message-state">{systemMessageLabels[systemKind]}</span> : null}
                  {message.state === "queued" ? <span className="chat-message-state">Queued</span> : null}
                  {message.state === "failed" ? <span className="chat-message-state chat-message-state--failed">Failed</span> : null}
                  {message.state === "cancelled" ? <span className="chat-message-state">Stopped</span> : null}
                </div>
                {editing?.id === message.id ? (
                  <MessageEditor value={editing.text} saving={editing.saving} error={editing.error}
                    onChange={(text) => setEditing((current) => current && { ...current, text, error: undefined })}
                    onSave={(files) => void saveEdit(files)} onCancel={() => setEditing(undefined)}
                    onError={(detail) => setEditing((current) => current && { ...current, error: detail || undefined })} />
                ) : commandApproval ? (
                  <CommandApprovalCard approval={commandApproval} requestId={message.id} blocked={blocked}
                    context={commandApproval.status === "pending" && !commandApproval.context ? laterReply(agent.messages, message) : undefined}
                    onResolve={onResolveCommandApproval} />
                ) : <div className="chat-markdown">
                  <MessageMarkdown text={message.text} agentId={agent.id} idPrefix={message.id}
                    streaming={message.state === "streaming"} />
                  {message.state === "streaming" ? <span className="chat-stream-cursor" aria-label="Responding" /> : null}
                </div>}
                {productQuestion?.status === "pending" && onResolveProductQuestion && !archived && (
                  <button className="chat-steer" type="button" disabled={blocked || resolvingQuestion === message.id}
                    title="Clear this question if you already answered it or it no longer applies."
                    onClick={() => void resolveQuestion(message.id)}>
                    {resolvingQuestion === message.id ? "Resolving…" : "Mark resolved"}
                  </button>
                )}
              </div>
              <MessageActions message={message} retrying={retrying} retryDisabled={retryDisabled}
                onRetry={message.id === retryId ? () => void retry(message.id, message.text) : undefined}
                editDisabledReason={message.state === "queued" ? undefined : editDisabledReason}
                onEdit={onEditMessage && !blocked && !editing && message.role === "user" && (message.turnId || message.state === "queued")
                  ? () => setEditing({ id: message.id, text: message.text }) : undefined}
                onDelete={onDeleteQueuedMessage && !blocked && message.role === "user" && message.state === "queued"
                  ? () => void deleteQueued(message.id) : undefined} />
            </article>
          );
        }), [retry, retryDisabled, retryId, retrying, agent.id, agent.messages, archived, blocked, hiddenMessages, onResolveCommandApproval, onResolveProductQuestion, resolveQuestion, resolvingQuestion,
          editing, editDisabledReason, onEditMessage, saveEdit, deleteQueued, onDeleteQueuedMessage]);

  const headerStatus = archived ? "Archived" : agent.lifecycleBusy ? "Updating…" : statusLabels[agent.status];
  const headerTone = archived || agent.lifecycleBusy ? "idle" : agent.status;
  const showWorkingIndicator = !archived && (headerTone === "working" || agent.canCancel);
  const agentTooltipId = useId();
  const nameTooltip = [
    projectLabel && `Project: ${projectLabel}`,
    repositoryScope && `Repositories: ${repositoryScope.map(({ id }) => id).join(", ")}`,
    agent.directTask && (repositoryScope ? "Read & write in selected repositories" : "General chat"),
    modelLabel,
    usageLabel,
  ].filter(Boolean).join("\n");

  return (
    <section ref={chat} className="workspace-chat" aria-label={`${recipient} chat`}>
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
            <h2 ref={title} className="chat-agent-title" tabIndex={0} aria-describedby={agentTooltipId}>
              <span className="chat-agent-name">{displayName}</span>
              <span className="chat-agent-divider" aria-hidden="true">|</span>
              <span className="chat-agent-status" data-status={headerTone}>{headerStatus.toLowerCase()}</span>
            </h2>
            <div className="chat-agent-tooltip" id={agentTooltipId} role="tooltip">
              <strong>{displayName}</strong>
              {nameTooltip && <span>{nameTooltip}</span>}
            </div>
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
              setHiddenMessages(new Set(agent.messages
                .filter((message) => !needsUserInput(message))
                .map((message) => message.id)));
              pinToBottom.current = true;
            }}>Clear chat</button>
            {onColorChange && <ColorChoice color={agentColor} defaultColor={agent.nativeChild ? undefined : taskColor}
              onChange={(color) => void onColorChange(color).catch((failure) =>
                setError(failure instanceof Error ? failure.message : "The color could not be changed."))} />}
            {onLifecycle && <>
              <button type="button" disabled={agent.lifecycleBusy} onClick={() => {
                setActionsOpen(false);
                onLifecycle(archived ? "restore" : "archive");
              }}>{archived ? "Restore" : "Archive task"}</button>
              <button type="button" disabled={agent.lifecycleBusy} onClick={() => {
                setActionsOpen(false);
                onLifecycle("delete");
              }}>Delete permanently…</button>
            </>}
          </div>
        </div>
        <button className="chat-icon-button" type="button" onClick={onClose}
          aria-label="Close conversation" title="Close conversation">
          <span aria-hidden="true">×</span>
        </button>
      </header>
      {agent.nativeChild && <div className="chat-native-child">
        <span>Read-only subagent transcript.</span>
        {agent.parentId && <button className="chat-steer" type="button"
          onClick={() => onOpenAgent?.(agent.parentId!)}>Open parent conversation</button>}
      </div>}
      {archived && <p className="chat-archive-notice">Archived {new Date(agent.archivedAt!).toLocaleString()}. Restore to continue this conversation.</p>}
      <div className="chat-transcript-wrap">
        <div className="chat-transcript" role="log" aria-label={`Conversation with ${recipient}`} aria-relevant="additions"
          ref={transcript} onScroll={(event) => {
            syncPinState(event.currentTarget);
          }}>
          {agent.messages.length === 0 ? (
            <p className="chat-empty">
              {agent.nativeChild ? "No messages yet." : `Send ${displayName} a message.`}
            </p>
          ) : null}
          {messageElements}
        </div>
        <InlineCodeCopy transcript={transcript} />
        {showJumpToLatest && <button className="chat-jump-latest" type="button" onClick={scrollToLatest}
          aria-label="Jump to latest message" title="Jump to latest message">
          <span aria-hidden="true">↓</span>
        </button>}
      </div>

      {!archived && !agent.nativeChild && <>
      <div ref={divider} className="chat-composer-resize" role="separator" tabIndex={0} aria-orientation="horizontal"
        aria-label="Resize chat input" aria-controls={composerId}
        onPointerDown={startComposerResize} onPointerMove={moveComposerResize} onPointerUp={endComposerResize}
        onPointerCancel={endComposerResize} onLostPointerCapture={endComposerResize} onKeyDown={composerResizeKey} />
      <form id={composerId} ref={composer} className="chat-composer" style={{ height: composerHeight }} onSubmit={submit}>
        {agent.queueDepth > 0 || showWorkingIndicator ? (
          <div className="chat-queue" aria-live="polite">
            {showWorkingIndicator && <OrbitSpinner />}
            {agent.queueDepth > 0 ? `${agent.queueDepth} queued${agent.queuePaused ? " · paused" : ""}`
              : agent.reconnecting ? (/^reconnecting/i.test(agent.reconnecting) ? agent.reconnecting : `Reconnecting… ${agent.reconnecting}`)
              : agent.awaitingSubagents ? `Waiting for ${agent.awaitingSubagents} subagent${agent.awaitingSubagents === 1 ? "" : "s"} — your messages reach the agent now.`
              : steerAction ? "Agent is working — sending will steer the current turn." : "Agent is working — new messages will queue."}
            {agent.queuePaused && onResumeQueue && <button className="chat-steer" type="button"
              disabled={blocked || resumingQueue} onClick={() => void resumeQueue()}>Resume queue</button>}
          </div>
        ) : null}
        {blocked && disabledReason && !shownInConversation(disabledReason) ? <p className="chat-disabled">{disabledReason}</p> : null}
        {!blocked && providerNotice ? <p className="chat-disabled chat-provider-notice" role="status">{providerNotice}
          {retryId && <button type="button" className="chat-steer" disabled={retryDisabled}
            onClick={() => {
              const failed = agent.messages.find(({ id }) => id === retryId);
              if (failed) void retry(failed.id, failed.text);
            }}>{retrying ? "Trying again…" : "Try again"}</button>}</p> : null}
        {error && !shownInConversation(error) ? <p className="chat-error" role="alert">{error}</p> : null}
        <div ref={composerBox} className="chat-composer-box" {...drop.dropProps}>
          <div className="chat-composer-input">
            <span className="chat-input-prompt" aria-hidden="true">&gt;</span>
            <textarea ref={composerInput} aria-label={`Message ${recipient}`} enterKeyHint="send" {...assist.inputProps}
              placeholder={repositoryScope?.length ? "Ask a question or describe a change" : "Message the agent"} rows={2}
              disabled={Boolean(agent.lifecycleBusy)} value={draft}
              onChange={(event) => updateDraft(event.target.value)} onBlur={() => { assist.onBlur(); flushDraft(); }} onKeyDown={handleComposerKey} />
            {assist.menu}
          </div>
          <div className="chat-composer-actions">
            <AttachmentPills files={drop.files} uploading={drop.uploading} onRemove={drop.remove} disabled={blocked} />
            {modelPicker}
            {onSteer && <label className="chat-steer-toggle">
              <input type="checkbox" role="switch" aria-label="Steer active turn" checked={steerEnabled}
                onChange={(event) => setSteerEnabled(event.target.checked)} />
              <span aria-hidden="true">{steerEnabled ? "Steer" : "Queue"}</span>
            </label>}
            {showWorkingIndicator ? (
              <button className="chat-send-button" type="button" disabled={blocked || cancelling || !agent.canCancel || !onCancel}
                aria-label={cancelling ? "Stopping current turn" : "Stop current turn"}
                title={cancelling ? "Stopping current turn" : "Stop current turn"}
                onClick={() => void cancelTurn()}>
                <LuSquare className="chat-stop-icon" fill="currentColor" strokeWidth={1.5} aria-hidden="true" />
              </button>
            ) : (
              <button className="chat-send-button" type="submit" disabled={!readyToSend}
                aria-label="Send message" title="Send message">
                <LuArrowUp strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </form>
      </>}
    </section>
  );
}

export function WorkspaceChat(props: ChatProps) {
  return <Conversation key={props.agent.id} {...props} />;
}
