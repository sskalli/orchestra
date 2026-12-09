import { LuFoldHorizontal, LuMaximize2, LuMinimize2, LuPanelLeftClose, LuPanelRightClose } from "react-icons/lu";
import type { CSSProperties, KeyboardEvent, ReactNode, Ref } from "react";
import type { PanelId, PanelSize } from "./workspace-layout.ts";
import type { AgentStatus } from "./workspace-runtime.ts";
import { statusLabels } from "./workspace-session-summary.ts";
import "./workspace-panels.css";

export const panelTitles: Record<PanelId, string> = {
  orchestrator: "Orchestrator", sessions: "Sessions", conversation: "Conversation",
};
/** Ctrl+Alt+1, 2 and 3 move between the panels. */
export const panelShortcuts: Record<PanelId, string> = { orchestrator: "1", sessions: "2", conversation: "3" };

type PanelProps = {
  id: PanelId;
  size: PanelSize;
  icon: ReactNode;
  /** A count or dot on the rail, such as unseen alerts. */
  /** A count on the rail, or with `dot` the open conversation's status as a dot. */
  badge?: { label: string; tone: "attention" | "error" | "working" | "muted"; dot?: AgentStatus };
  /** Shown on the rail instead of the panel's title, such as the selected session's name. */
  railLabel?: string;
  onExpand: () => void;
  /** The resize handle on the panel's left edge, when the divider there can be dragged. */
  edge?: ReactNode;
  panelRef?: Ref<HTMLElement>;
  style?: CSSProperties;
  attributes?: Record<`data-${string}`, string | undefined>;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
};

/**
 * One workspace panel. As a rail it shows a button to expand it while its contents stay mounted behind it, so
 * drafts, scroll positions and filters are kept.
 */
export function WorkspacePanel({ id, size, icon, badge, railLabel, onExpand, edge, panelRef, style, attributes, onKeyDown, children }: PanelProps) {
  const title = panelTitles[id];
  const folded = size === "rail" || size === "hidden";
  const label = railLabel ? `${title}: ${railLabel}` : title;
  return <section ref={panelRef} id={`workspace-panel-${id}`} className={`sw-panel sw-panel--${id}`} data-size={size}
    style={style} aria-label={title} onKeyDown={onKeyDown} {...attributes}>
    {edge}
    {size === "rail" && <button type="button" className="sw-panel-rail" onClick={onExpand}
      aria-label={`Expand ${label}`} title={`Expand ${label} (Ctrl+Alt+${panelShortcuts[id]})`}>
      <span className="sw-panel-rail-icon" aria-hidden="true">{icon}</span>
      {badge && (badge.dot
        ? <span className="sw-panel-rail-dot" data-status={badge.dot} role="img" aria-label={statusLabels[badge.dot]} title={statusLabels[badge.dot]} />
        : <span className="sw-panel-rail-badge" data-tone={badge.tone}>{badge.label}</span>)}
      <span className="sw-panel-rail-label" aria-hidden="true">{railLabel ?? title}</span>
    </button>}
    <div className="sw-panel-content" inert={folded} aria-hidden={folded || undefined}>{children}</div>
  </section>;
}

/** Collapse and focus buttons for a panel's header. */
export function PanelControls({ id, size, narrow, onCollapse, onFocus, onUnfocus }: {
  id: PanelId; size: PanelSize; narrow: boolean;
  onCollapse: () => void; onFocus: () => void; onUnfocus: () => void;
}) {
  const title = panelTitles[id];
  const CollapseIcon = id === "orchestrator" ? LuPanelLeftClose : id === "conversation" ? LuPanelRightClose : LuFoldHorizontal;
  const focused = size === "full";
  return <div className="sw-panel-controls">
    {!narrow && <button type="button" className="interface-icon-button" onClick={focused ? onUnfocus : onFocus}
      aria-pressed={focused} aria-label={focused ? `Exit focus on ${title}` : `Focus ${title}`}
      title={focused ? "Exit focus (Esc)" : `Focus ${title}`}>
      {focused ? <LuMinimize2 aria-hidden="true" strokeWidth={1.5} /> : <LuMaximize2 aria-hidden="true" strokeWidth={1.5} />}
    </button>}
    {!narrow && <button type="button" className="interface-icon-button" onClick={onCollapse}
      aria-label={`Collapse ${title}`} title={`Collapse ${title}`}>
      <CollapseIcon aria-hidden="true" strokeWidth={1.5} />
    </button>}
  </div>;
}

/** The header of a panel that is not showing a chat, styled like the chat header. */
export function PanelHeader({ title, children, controls }: { title: ReactNode; children?: ReactNode; controls: ReactNode }) {
  return <header className="chat-header sw-panel-header">
    <div className="chat-header-copy"><h2 className="chat-agent-title"><span className="chat-agent-name">{title}</span></h2></div>
    {children}
    {controls}
  </header>;
}

/** On narrow screens one panel shows at a time; these tabs switch between them. */
export function PanelTabs({ active, onSelect, badges }: {
  active: PanelId; onSelect: (id: PanelId) => void; badges: Partial<Record<PanelId, string>>;
}) {
  return <nav className="sw-panel-tabs" aria-label="Panels">
    {(["orchestrator", "sessions", "conversation"] as const).map((id) => <button key={id} type="button"
      aria-current={id === active ? "page" : undefined} aria-controls={`workspace-panel-${id}`} onClick={() => onSelect(id)}>
      {panelTitles[id]}{badges[id] && <span className="sw-panel-rail-badge" data-tone="attention">{badges[id]}</span>}
    </button>)}
  </nav>;
}
