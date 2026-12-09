import { OrbitSpinner } from "./workspace-orbit-spinner.tsx";
import { needsUserInput, waitingText } from "./workspace-status.ts";
import { agentAppearance } from "./workspace-agent-appearance.ts";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { LuArrowUp, LuSquare } from "react-icons/lu";
import { InlineCodeCopy } from "./workspace-markdown.tsx";
import { useComposerAssist } from "./workspace-composer.tsx";
import { AttachmentPills, useFileDrop, withAttachments } from "./workspace-file-drop.tsx";
import type { AttachedFile } from "./workspace-file-drop.tsx";
import type { WorkspaceAgent } from "./workspace-types.ts";
import { CommandApprovalCard, commandApprovalLabels, laterReply } from "./workspace-approval-card.tsx";
import type { ResolveCommandApproval } from "./workspace-approval-card.tsx";
import { isBlankReply, MessageActions, MessageEditor, MessageMarkdown, systemMessageLabels } from "./workspace-chat-message.tsx";
import { messageLengthProblem, OrderedSends, restoredDraft, retryableMessageId } from "./workspace-chat-recovery.ts";

import { useComposerResize } from "./use-composer-resize.ts";
import { ChatHeader } from "./workspace-chat-header.tsx";

import "./workspace-chat.css";

type ChatAgent = WorkspaceAgent;

type ChatProps = {
  agent: ChatAgent;
  projectLabel?: string;
  /** The model and effort picker, shown first in the composer toolbar. */
  modelPicker?: ReactNode;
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
  /** Sends a queued message into the running turn now instead of after it. */
  onSteerQueuedMessage?: (messageId: string) => Promise<void>;
  onCancel?: () => Promise<void>;
  onResolveCommandApproval?: ResolveCommandApproval;
  /** Clears a pending product question by hand. */
  onResolveProductQuestion?: (questionId: string) => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  /** Closes the conversation; without it the header has no close button. */
  onClose?: () => void;
  onOpenAgent?: (id: string) => void;
  onRename?: (name: string) => Promise<void>;
  onLifecycle?: (action: "archive" | "restore" | "delete") => void;
  /** Menu wording for archive and delete, when this chat is not an ordinary task, such as the orchestrator. */
  lifecycleLabels?: { archive: string; delete: string };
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

function Conversation({
  agent, projectLabel, draft: initialDraft, composerHeight, onComposerHeightChange, onDraftInput, onDraftChange, onDraftRestore, onSend, onSteer, onEditMessage, onDeleteQueuedMessage, onSteerQueuedMessage, onCancel, onResumeQueue, onClose,
  disabled, disabledReason, providerNotice, focusMessageId, focusRequest, onOpenAgent, onLifecycle, lifecycleLabels, onRename, onResolveCommandApproval, onResolveProductQuestion, modelPicker, headerActions,
}: ChatProps) {
  const transcript = useRef<HTMLDivElement>(null);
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
  const composerId = useId();
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const composerBox = useRef<HTMLDivElement>(null);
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
  const { displayName } = agentAppearance(agent);
  const recipient = `${projectLabel ? `${projectLabel} / ` : ""}${displayName}`;
  const archived = agent.archivedAt !== undefined;
  const blocked = Boolean(disabled || archived || agent.lifecycleBusy || agent.nativeChild);
  const sending = pendingSends > 0;
  const assist = useComposerAssist({ textarea: composerInput, anchor: composerBox, value: draft, disabled: Boolean(agent.lifecycleBusy) });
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

  const { divider, dividerProps } = useComposerResize({ chat, composer, remountKey: archived, onHeightChange: onComposerHeightChange,
    onLayoutChange: () => {
      if (pinToBottom.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
    } });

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

  const [steeringQueued, setSteeringQueued] = useState<string>();
  const steerQueued = useCallback(async (messageId: string) => {
    if (!onSteerQueuedMessage) return;
    setSteeringQueued(messageId);
    setError("");
    try {
      await onSteerQueuedMessage(messageId);
      pinToBottom.current = true;
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : "The queued message could not steer the current turn.");
    } finally {
      if (mounted.current) setSteeringQueued(undefined);
    }
  }, [onSteerQueuedMessage]);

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
                    context={commandApproval.status === "pending" && !commandApproval.context && !commandApproval.requestedBy
                      ? laterReply(agent.messages, message) : undefined}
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
                  ? () => void deleteQueued(message.id) : undefined}
                onSteer={onSteerQueuedMessage && !blocked && agent.canSteer && editing?.id !== message.id && message.role === "user" &&
                  message.state === "queued" ? () => void steerQueued(message.id) : undefined}
                steering={steeringQueued !== undefined} />
            </article>
          );
        }), [retry, retryDisabled, retryId, retrying, agent.id, agent.messages, archived, blocked, hiddenMessages, onResolveCommandApproval, onResolveProductQuestion, resolveQuestion, resolvingQuestion,
          editing, editDisabledReason, onEditMessage, saveEdit, deleteQueued, onDeleteQueuedMessage,
          agent.canSteer, steerQueued, steeringQueued, onSteerQueuedMessage]);

  const headerStatus = archived ? "Archived" : agent.lifecycleBusy ? "Updating…" : statusLabels[agent.status];
  const headerTone = archived || agent.lifecycleBusy ? "idle" : agent.status;
  const showWorkingIndicator = !archived && (headerTone === "working" || agent.canCancel);

  return (
    <section ref={chat} className="workspace-chat" aria-label={`${recipient} chat`}>
      <ChatHeader agent={agent} displayName={displayName} status={headerStatus} tone={headerTone} archived={archived}
        headerActions={headerActions} onRename={onRename} onLifecycle={onLifecycle} lifecycleLabels={lifecycleLabels} onClose={onClose}
        onClearChat={() => {
          setHiddenMessages(new Set(agent.messages.filter((message) => !needsUserInput(message)).map((message) => message.id)));
          pinToBottom.current = true;
        }} />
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
{...dividerProps} />
      <form id={composerId} ref={composer} className="chat-composer" style={{ height: composerHeight }} onSubmit={submit}>
        {agent.queueDepth > 0 || showWorkingIndicator ? (
          <div className="chat-queue" aria-live="polite">
            {showWorkingIndicator && headerTone !== "attention" && headerTone !== "error" && <OrbitSpinner />}
            {agent.queueDepth > 0 ? `${agent.queueDepth} queued${agent.queuePaused ? " · paused" : ""}`
              : agent.reconnecting ? (/^reconnecting/i.test(agent.reconnecting) ? agent.reconnecting : `Reconnecting… ${agent.reconnecting}`)
              : waitingText(agent) ? `${waitingText(agent)} — your messages reach the agent now.`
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
              placeholder="Ask a question or describe a change" rows={2}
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
