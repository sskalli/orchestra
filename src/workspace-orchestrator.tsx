import { LuArrowUp } from "react-icons/lu";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { UnknownCommandOutcome } from "./workspace-commands.ts";
import { messageLengthProblem } from "./workspace-chat-recovery.ts";
import { useComposerAssist } from "./workspace-composer.tsx";
import { ModelPicker } from "./workspace-model-picker.tsx";
import type { ModelChange } from "./workspace-model-picker.tsx";
import { chooseModelSettings } from "./workspace-models.ts";
import "./workspace-orchestrator.css";

/**
 * Starts the orchestrator chat with its first message. The orchestrator is an ordinary session that the server
 * marks as the workspace's orchestrator, so it stays in this panel.
 */
export function OrchestratorStart({ header, draft, onDraftChange, blocked, blockedReason, onStart }: {
  header: ReactNode;
  draft: string;
  onDraftChange: (text: string) => void;
  blocked: boolean;
  blockedReason?: string;
  onStart: (text: string, choice: ModelChange) => Promise<void>;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [modelChoice, setModelChoice] = useState<ModelChange>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const assist = useComposerAssist({ textarea: input, anchor: input, value: draft, disabled: pending || blocked });

  async function submit() {
    const text = draft.trim();
    if (!text || pending || blocked || unknownOutcome) return;
    const tooLong = messageLengthProblem(text);
    if (tooLong) {
      setError(tooLong);
      return;
    }
    setPending(true);
    setError("");
    try {
      await onStart(text, modelChoice);
    } catch (failure) {
      if (failure instanceof UnknownCommandOutcome) {
        setUnknownOutcome(true);
        setError("Orchestra could not confirm what happened. Check the session list before sending again.");
      } else setError(failure instanceof Error ? failure.message : "The orchestrator could not be started.");
    } finally {
      setPending(false);
    }
  }

  return <section className="workspace-chat sw-orchestrator-start" aria-label="Orchestrator chat">
    {header}
    <div className="chat-transcript-wrap">
      <div className="sw-orchestrator-intro">
        <p>A chat that stays beside your sessions. Ask it about the workspace, plan work, or think out loud. Its first
          message starts an ordinary session that keeps this panel.</p>
        {blocked && blockedReason && <p className="sw-orchestrator-blocked" role="status">{blockedReason}</p>}
      </div>
    </div>
    <form className="chat-composer sw-orchestrator-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {error && <p className="chat-error" role="alert">{error}</p>}
      <div className="chat-composer-box">
        <div className="chat-composer-input">
          <span className="chat-input-prompt" aria-hidden="true">&gt;</span>
          <textarea ref={input} aria-label="Message the orchestrator" enterKeyHint="send" {...assist.inputProps}
            placeholder="Ask the orchestrator" rows={2} disabled={pending} value={draft}
            onChange={(event) => onDraftChange(event.target.value)} onBlur={assist.onBlur} onKeyDown={(event) => {
              if (assist.handleKey(event)) return;
              if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }} />
          {assist.menu}
        </div>
        <div className="chat-composer-actions">
          <ModelPicker newTask disabled={pending} settings={chooseModelSettings({ source: "provider-default" }, modelChoice)}
            onChange={(change) => setModelChoice((current) => ({ ...current, ...change }))} />
          <button className="chat-send-button" type="submit" disabled={blocked || pending || unknownOutcome || !draft.trim()}
            aria-label={pending ? "Starting the orchestrator" : "Send message"} title="Send message">
            <LuArrowUp strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
    </form>
  </section>;
}
