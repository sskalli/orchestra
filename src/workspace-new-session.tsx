import { useEffect, useRef, useState } from "react";
import { UnknownCommandOutcome } from "./workspace-commands.ts";
import { messageLengthProblem } from "./workspace-chat-recovery.ts";
import { LuArrowUp } from "react-icons/lu";
import { useComposerAssist } from "./workspace-composer.tsx";
import { AttachmentPills, useFileDrop, withAttachments } from "./workspace-file-drop.tsx";
import { ModelPicker } from "./workspace-model-picker.tsx";
import type { ModelChange } from "./workspace-model-picker.tsx";
import { chooseModelSettings } from "./workspace-models.ts";
import "./workspace-new-session.css";

type NewSessionComposerProps = {
  open: boolean;
  blocked: boolean;
  onCancel: () => void;
  onCreate: (name: string, choice: ModelChange) => Promise<string>;
  onSend: (agentId: string, text: string) => Promise<void>;
  onStarted: (agentId: string) => void;
};

export function NewSessionComposer({ open, blocked, onCancel, onCreate, onSend, onStarted }: NewSessionComposerProps) {
  const prompt = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [modelChoice, setModelChoice] = useState<ModelChange>({});
  const [createdId, setCreatedId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const assist = useComposerAssist({ textarea: prompt, anchor: prompt, value: text, disabled: pending || !open });
  const drop = useFileDrop({ disabled: pending || !open, onError: setError, scope: "new-session" });

  useEffect(() => {
    if (open) prompt.current?.focus();
  }, [open]);

  function reset() {
    setText("");
    setName("");
    setModelChoice({});
    setCreatedId(undefined);
    setError("");
    setUnknownOutcome(false);
  }

  function cancel() {
    if (pending) return;
    reset();
    // Files of a message that will never be sent are deleted.
    drop.discard();
    onCancel();
  }

  async function submit() {
    const typed = text.trim();
    const firstMessage = withAttachments(typed, drop.files);
    if (pending || blocked || unknownOutcome || !firstMessage) return;
    const tooLong = messageLengthProblem(firstMessage);
    if (tooLong) {
      setError(tooLong);
      return;
    }
    setPending(true);
    setError("");
    try {
      let agentId = createdId;
      if (!agentId) {
        const title = name.trim() || (typed || drop.files[0].name).split("\n", 1)[0].slice(0, 60).trimEnd();
        agentId = await onCreate(title, modelChoice);
        setCreatedId(agentId);
      }
      await onSend(agentId, firstMessage);
      reset();
      drop.clear();
      onStarted(agentId);
    } catch (error) {
      if (error instanceof UnknownCommandOutcome) {
        setUnknownOutcome(true);
        setError("Orchestra could not confirm what happened. Check the session list for the session and its chat for your message before sending again.");
      } else {
        setError(error instanceof Error ? error.message : "The first message could not be sent.");
      }
    } finally {
      setPending(false);
    }
  }

  // The same view as an open session's chat, empty: its header names the session, and the composer starts it.
  return <section className="workspace-chat new-session" hidden={!open} aria-label="New session chat" onKeyDown={(event) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.stopPropagation();
      cancel();
    }
  }}>
    <header className="chat-header">
      <div className="chat-header-copy">
        <h2 className="chat-agent-title">
          <input className="new-session-name" value={name} placeholder="New session" maxLength={60} size={Math.max(12, name.length + 1)}
            aria-label="Session name (optional; uses the first line of your message)" title="Name this session (optional)"
            onChange={(event) => setName(event.target.value)} disabled={pending || Boolean(createdId)}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); prompt.current?.focus(); } }} />
          <span className="chat-agent-divider" aria-hidden="true">|</span>
          <span className="chat-agent-status" data-status="idle">idle</span>
        </h2>
      </div>
      <button type="button" className="chat-icon-button" aria-label="Close new session" title="Close new session" onClick={cancel} disabled={pending}>×</button>
    </header>
    <div className="chat-transcript-wrap">
      <div className="new-session-empty">
        <p>Write the first message to start a session. It can read every workspace folder and asks before writing.</p>
      </div>
    </div>
    <form className="chat-composer new-session-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {createdId && error && !unknownOutcome && <p className="chat-error">Your session is open. Send again to deliver the message to it.</p>}
      {error && <p className="chat-error" role="alert">{error}</p>}
      <div className="chat-composer-box" {...drop.dropProps}>
        <div className="chat-composer-input">
          <span className="chat-input-prompt" aria-hidden="true">&gt;</span>
          <textarea ref={prompt} aria-label="First message" enterKeyHint="send" {...assist.inputProps}
            placeholder="Ask a question or describe a change" rows={2} disabled={pending} value={text}
            onChange={(event) => setText(event.target.value)} onBlur={assist.onBlur} onKeyDown={(event) => {
              if (assist.handleKey(event)) return;
              if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }} />
          {assist.menu}
        </div>
        <div className="chat-composer-actions">
          <AttachmentPills files={drop.files} uploading={drop.uploading} onRemove={drop.remove} disabled={pending || Boolean(createdId)} />
          <ModelPicker newTask disabled={pending || Boolean(createdId)}
            settings={chooseModelSettings({ source: "provider-default" }, modelChoice)}
            onChange={(change) => setModelChoice((current) => ({ ...current, ...change }))} />
          <button className="chat-send-button" type="submit" disabled={blocked || pending || unknownOutcome || (!text.trim() && !drop.files.length)}
            aria-label={pending ? "Starting the session" : createdId ? "Send again" : "Start session"} title={createdId ? "Send again" : "Start session"}>
            <LuArrowUp strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
    </form>
  </section>;
}
