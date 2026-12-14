// The archived sessions list, opened from the session panel's header.
import type { RefObject } from "react";
import { agentAppearance } from "../../../shared/agent-appearance.ts";
import type { Agent } from "../../state/snapshot.ts";

export function ArchivedSessions({ agents, archivedAgents, connected, toggle, onClose, onOpen, onLifecycle }: {
  agents: Agent[];
  archivedAgents: Agent[];
  connected: boolean;
  /** The button that opened the list, which gets focus back when it closes. */
  toggle: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onOpen: (agentId: string) => void;
  onLifecycle: (action: "restore" | "delete", agentId: string) => void;
}) {
  const close = () => {
    onClose();
    toggle.current?.focus();
  };
  return (
    <section className="sw-archive-list" aria-label="Archived agents" onKeyDown={(event) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    }}>
      <header><strong>Archived agents</strong><button type="button" aria-label="Close archived agents" onClick={close}>×</button></header>
      {!archivedAgents.length && <p>No archived agents.</p>}
      {archivedAgents.map((agent) => {
        const parent = agents.find((entry) => entry.id === agent.parentId);
        return <article key={agent.id}>
          <button type="button" onClick={() => { onOpen(agent.id); onClose(); }}>{agentAppearance(agent).displayName}</button>
          {parent && <small>Parent: {agentAppearance(parent).displayName}</small>}
          <small>Archived {new Date(agent.archivedAt!).toLocaleString()}</small>
          {!agent.nativeChild && <div><button type="button" disabled={!connected || agent.lifecycleBusy} onClick={() => onLifecycle("restore", agent.id)}>Restore</button>
            <button type="button" disabled={!connected || agent.lifecycleBusy} onClick={() => onLifecycle("delete", agent.id)}>Delete permanently…</button></div>}
        </article>;
      })}
    </section>
  );
}
