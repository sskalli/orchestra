import { LuChevronRight, LuEllipsis, LuSearch } from "react-icons/lu";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { OrbitSpinner } from "./workspace-orbit-spinner.tsx";
import { formatTokenCount, relativeTime, statusCounts, statusLabels, visibleSessionRows } from "./workspace-session-summary.ts";
import type { SessionListView, SessionRow, SessionSort, SessionStatusFilter } from "./workspace-session-summary.ts";
import "./workspace-session-list.css";

const filterLabels: Record<SessionStatusFilter, string> = {
  all: "All", attention: "Needs attention", working: "Running", idle: "Idle", error: "Failed",
};
const sortLabels: Record<SessionSort, string> = { recent: "Recent activity", status: "Status", name: "Name" };
const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type SessionListProps = {
  /** Rows, or a grid of cards that fits as many per line as the panel allows. */
  display: "rows" | "cards";
  rows: SessionRow[];
  view: SessionListView;
  onViewChange: (view: SessionListView) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** A click on the list's empty space, outside every session, closes the open conversation. */
  onClearSelection: () => void;
  onRename: (id: string, name: string) => Promise<void>;
  onArchive: (id: string) => void;
  onDelete: (id: string) => void;
  onCancel: (id: string) => Promise<void>;
  now: number;
  /** Shown instead of the list while sessions are loading or the engine is unavailable. */
  status?: { kind: "loading" | "blocked" | "filtered"; message: string };
  /** Starts a new session from the empty state, when sessions can be created. */
  onNewSession?: () => void;
  disabled: boolean;
};

/** Whether the session or one of its subagents is the open conversation; subagents are not listed themselves. */
function contains(row: SessionRow, id: string | null): boolean {
  return row.agent.id === id || row.children.some((child) => contains(child, id));
}

/** A session's actions behind one button: stop while it runs, rename, archive and delete. */
function SessionMenu({ row, disabled, cancelling, onCancel, onRename, onArchive, onDelete }: {
  row: SessionRow; disabled: boolean; cancelling: boolean;
  onCancel: () => void; onRename: () => void; onArchive: () => void; onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { agent } = row;
  const busy = Boolean(agent.lifecycleBusy);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", close);
    root.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  function choose(action: () => void) {
    setOpen(false);
    button.current?.focus();
    action();
  }

  function keys(event: KeyboardEvent<HTMLSpanElement>) {
    if (!open) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); button.current?.focus(); }
      setOpen(false);
      return;
    }
    const items = [...root.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? []];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    items[(target + items.length) % items.length]?.focus();
  }

  return <span ref={root} className="sw-session-actions" data-open={open || undefined} onKeyDown={keys}>
    <button ref={button} type="button" className="interface-icon-button" aria-label={`Actions for ${row.name}`} title="Actions"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
      <LuEllipsis aria-hidden="true" strokeWidth={1.5} />
    </button>
    {open && <span className="sw-session-menu" role="menu" aria-label={`Actions for ${row.name}`}>
      {agent.canCancel && <button type="button" role="menuitem" disabled={disabled || cancelling} onClick={() => choose(onCancel)}>Stop current turn</button>}
      <button type="button" role="menuitem" disabled={busy} onClick={() => choose(onRename)}>Rename</button>
      <button type="button" role="menuitem" disabled={busy} onClick={() => choose(onArchive)}>Archive</button>
      <button type="button" role="menuitem" className="is-danger" disabled={busy} onClick={() => choose(onDelete)}>Delete permanently…</button>
    </span>}
  </span>;
}

export function SessionList({ display, rows, view, onViewChange, selectedId, onSelect, onClearSelection, onRename, onArchive, onDelete, onCancel, now, status, onNewSession, disabled }: SessionListProps) {
  const [cancelling, setCancelling] = useState<Set<string>>(() => new Set());
  const [renaming, setRenaming] = useState<{ id: string; name: string; error?: string; saving?: boolean }>();
  // Sessions whose subagent list is open; selecting a subagent opens its session's list.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const parent = rows.find((row) => row.agent.id !== selectedId && contains(row, selectedId));
    if (parent && !expanded.has(parent.agent.id)) setExpanded((current) => new Set(current).add(parent.agent.id));
  }, [selectedId]);
  const list = useRef<HTMLUListElement>(null);
  const counts = useMemo(() => statusCounts(rows), [rows]);
  const visible = useMemo(() => visibleSessionRows(rows, view), [rows, view]);
  const filtering = view.filter !== "all" || Boolean(view.query.trim());

  async function cancel(id: string) {
    setCancelling((current) => new Set(current).add(id));
    try {
      await onCancel(id);
    } finally {
      setCancelling((current) => {
        const updated = new Set(current);
        updated.delete(id);
        return updated;
      });
    }
  }

  async function saveName() {
    if (!renaming || renaming.saving) return;
    const name = renaming.name.trim();
    const current = rows.find(({ agent }) => agent.id === renaming.id);
    if (!name || name === current?.agent.name) {
      setRenaming(undefined);
      return;
    }
    setRenaming({ ...renaming, saving: true, error: undefined });
    try {
      await onRename(renaming.id, name);
      setRenaming(undefined);
      requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(renaming.id)}"]`)?.focus());
    } catch (error) {
      setRenaming({ ...renaming, saving: false, error: error instanceof Error ? error.message : "The session could not be renamed." });
    }
  }

  // Arrow keys move between sessions; in cards, up and down move by a whole line of the grid.
  function moveFocus(event: KeyboardEvent<HTMLUListElement>) {
    const items = [...list.current?.querySelectorAll<HTMLButtonElement>("[data-session-id]") ?? []];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0 || !list.current) return;
    const columns = display === "cards"
      ? Math.max(1, getComputedStyle(list.current).gridTemplateColumns.split(" ").filter(Boolean).length) : 1;
    const target = { ArrowDown: index + columns, ArrowUp: index - columns, Home: 0, End: items.length - 1,
      ...(display === "cards" ? { ArrowRight: index + 1, ArrowLeft: index - 1 } : {}) }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, target))]?.focus();
  }

  function renderName(row: SessionRow) {
    if (renaming?.id !== row.agent.id) {
      return <>
        <span className="sw-session-name">{row.name}</span>
        {row.roleLabel && <span className="sw-session-role">{row.roleLabel}</span>}
      </>;
    }
    return <form className="sw-session-rename" onSubmit={(event) => { event.preventDefault(); void saveName(); }}>
      <input autoFocus value={renaming.name} aria-label={`Rename ${row.name}`} disabled={renaming.saving}
        aria-invalid={renaming.error ? true : undefined} title={renaming.error}
        onChange={(event) => setRenaming({ ...renaming, name: event.target.value, error: undefined })}
        onBlur={() => { if (!renaming.error) void saveName(); }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); setRenaming(undefined); }
        }} />
      {renaming.error && <span role="alert">{renaming.error}</span>}
    </form>;
  }

  function renderDot(row: SessionRow) {
    const { agent } = row;
    // A running turn that waits for the user, or failed, shows that colour, not the spinner.
    const working = agent.status === "working" || (Boolean(agent.canCancel) && agent.status !== "attention" && agent.status !== "error");
    return <span className="sw-session-dot" data-status={working ? "working" : agent.status} title={statusLabels[agent.status]} aria-hidden="true">
      {working && <OrbitSpinner />}
    </span>;
  }

  function renderMain(row: SessionRow, className: string, children: ReactNode) {
    const { agent } = row;
    const statusText = agent.lifecycleBusy ? "Updating…" : statusLabels[agent.status];
    // While renaming, the name field takes the click and the keyboard.
    if (renaming?.id === agent.id) return <div className={className}>{children}</div>;
    return <button type="button" className={className} data-session-id={agent.id}
      aria-current={agent.id === selectedId ? "true" : undefined} onClick={() => onSelect(agent.id)}>
      <span className="sw-visually-hidden">{statusText}: </span>
      {children}
    </button>;
  }

  function renderMenu(row: SessionRow) {
    const { agent } = row;
    return <SessionMenu row={row} disabled={disabled} cancelling={cancelling.has(agent.id)}
      onCancel={() => void cancel(agent.id)} onRename={() => setRenaming({ id: agent.id, name: agent.name })}
      onArchive={() => onArchive(agent.id)} onDelete={() => onDelete(agent.id)} />;
  }

  function tokens(row: SessionRow) {
    return row.tokens ? `${formatTokenCount(row.tokens.total)}${row.tokens.partial ? "*" : ""}` : undefined;
  }
  const tokensTitle = (row: SessionRow) => row.tokens
    ? `${row.tokens.total.toLocaleString()} tokens${row.tokens.partial ? " (partial)" : ""}` : "No usage recorded";
  const lastTitle = (row: SessionRow) => row.lastActivityAt ? `Last activity ${fullTime.format(row.lastActivityAt)}` : undefined;

  function toggleSubagents(id: string) {
    setExpanded((current) => {
      const updated = new Set(current);
      if (!updated.delete(id)) updated.add(id);
      return updated;
    });
  }

  /** Every subagent below a session, in order, with how deep it sits. */
  function descendants(row: SessionRow, depth = 0): { row: SessionRow; depth: number }[] {
    return row.children.flatMap((child) => [{ row: child, depth }, ...descendants(child, depth + 1)]);
  }

  /**
   * Only the selected session shows how many subagents it has and how many are working. The line opens a list of them,
   * each with its status, activity and last activity; picking one opens its chat.
   */
  function renderSubagents(row: SessionRow) {
    if (!row.subagents || !contains(row, selectedId)) return null;
    const { id } = row.agent;
    const open = expanded.has(id);
    return <div className="sw-session-subagents">
      <button type="button" className="sw-session-subagents-toggle" aria-expanded={open}
        aria-controls={`subagents-${id}`} onClick={() => toggleSubagents(id)}>
        <LuChevronRight aria-hidden="true" strokeWidth={1.5} />
        {row.subagents} {row.subagents === 1 ? "subagent" : "subagents"}
        {row.workingSubagents > 0 && <> · <span className="sw-session-subagents-working">{row.workingSubagents} working</span></>}
      </button>
      {open && <ul id={`subagents-${id}`} className="sw-session-children" aria-label={`Subagents of ${row.name}`}>
        {descendants(row).map(({ row: child, depth }) => <li key={child.agent.id}>
          <button type="button" className="sw-session-child" data-session-id={child.agent.id}
            style={{ "--child-depth": depth } as CSSProperties}
            aria-current={child.agent.id === selectedId ? "true" : undefined} onClick={() => onSelect(child.agent.id)}>
            <span className="sw-session-child-agent">
              <span className="sw-visually-hidden">{statusLabels[child.agent.status]}: </span>
              {renderDot(child)}
              <span className="sw-session-child-name">{child.name}</span>
              {child.roleLabel && <span className="sw-session-role">{child.roleLabel}</span>}
              <span className="sw-session-child-activity" data-tone={child.activity.tone}>{child.activity.text}</span>
            </span>
            {/* The same columns as the sessions above it, shown when the list is wide enough for them. */}
            <span className="sw-session-child-tokens" title={tokensTitle(child)}>{tokens(child) ?? <span className="is-muted">—</span>}</span>
            <span className="sw-session-child-started" title={child.startedAt ? `Started ${fullTime.format(child.startedAt)}` : undefined}>
              {child.startedAt ? relativeTime(child.startedAt, now) : "—"}
            </span>
            <span className="sw-session-child-last" title={lastTitle(child)}>{child.lastActivityAt ? relativeTime(child.lastActivityAt, now) : "—"}</span>
          </button>
        </li>)}
      </ul>}
    </div>;
  }

  function renderCard(row: SessionRow): ReactNode {
    const { agent } = row;
    return <li key={agent.id} className="sw-session-card" data-selected={contains(row, selectedId) || undefined}>
      {renderMain(row, "sw-session-card-main", <>
        <span className="sw-session-card-head">{renderDot(row)}{renderName(row)}</span>
        <span className="sw-session-card-activity" data-tone={row.activity.tone}>{row.activity.text}</span>
        <span className="sw-session-card-meta">
          <span title={tokensTitle(row)}>{tokens(row) ? `${tokens(row)} tokens` : "— tokens"}</span>
          <span title={lastTitle(row)}>{row.lastActivityAt ? relativeTime(row.lastActivityAt, now) : "—"}</span>
        </span>
      </>)}
      {renderSubagents(row)}
      {renderMenu(row)}
    </li>;
  }

  function renderRow(row: SessionRow): ReactNode {
    const { agent } = row;
    return <li key={agent.id}>
      <div className="sw-session-row" data-selected={contains(row, selectedId) || undefined}>
        {renderMain(row, "sw-session-main", <>
          {renderDot(row)}
          <span className="sw-session-title">{renderName(row)}</span>
          <span className="sw-session-activity" data-tone={row.activity.tone}>{row.activity.text}</span>
          <span className="sw-session-tokens" title={tokensTitle(row)}>{tokens(row) ?? <span className="is-muted">—</span>}</span>
          <span className="sw-session-started" title={row.startedAt ? `Started ${fullTime.format(row.startedAt)}` : undefined}>
            {row.startedAt ? relativeTime(row.startedAt, now) : "—"}
          </span>
          <span className="sw-session-last" title={lastTitle(row)}>{row.lastActivityAt ? relativeTime(row.lastActivityAt, now) : "—"}</span>
        </>)}
        {renderMenu(row)}
        {renderSubagents(row)}
      </div>
    </li>;
  }

  return <div className="sw-session-list">
    <div className="sw-session-toolbar">
      <div className="sw-session-filters" role="group" aria-label="Filter sessions by status">
        {(Object.keys(filterLabels) as SessionStatusFilter[]).map((filter) => (filter === "all" || counts[filter] > 0 || view.filter === filter) &&
          <button key={filter} type="button" aria-pressed={view.filter === filter} data-status={filter}
            onClick={() => onViewChange({ ...view, filter })}>
            {filterLabels[filter]}<span>{counts[filter]}</span>
          </button>)}
      </div>
      <label className="sw-session-search">
        <LuSearch aria-hidden="true" />
        <input type="search" value={view.query} placeholder="Search" aria-label="Search sessions"
          onChange={(event) => onViewChange({ ...view, query: event.target.value })} />
      </label>
      <label className="sw-session-sort">
        <span>Sort</span>
        <select value={view.sort} aria-label="Sort sessions" onChange={(event) => onViewChange({ ...view, sort: event.target.value as SessionSort })}>
          {(Object.keys(sortLabels) as SessionSort[]).map((sort) => <option key={sort} value={sort}>{sortLabels[sort]}</option>)}
        </select>
      </label>
    </div>
    {display === "rows" && <div className="sw-session-columns" aria-hidden="true">
      <span>Agent</span><span>Tokens</span><span>Started</span><span>Active</span><span />
    </div>}
    <div className="sw-session-scroll" onClick={(event) => {
      if (!(event.target as Element).closest("li, button, a, input, select, textarea")) onClearSelection();
    }}>
      {status ? <div className="sw-session-empty" role="status" data-kind={status.kind}>
        {status.kind === "loading" && <OrbitSpinner />}
        <p>{status.message}</p>
      </div> : !rows.length ? <div className="sw-session-empty" role="status">
        <p><strong>No sessions yet</strong></p>
        <p>Start a session to work on a question or a change. It reads every workspace folder.</p>
        {onNewSession && <button type="button" className="sw-session-cta" onClick={onNewSession}>New session</button>}
      </div> : !visible.length ? <div className="sw-session-empty" role="status">
        <p>No sessions match {filtering ? "these filters" : "this view"}.</p>
        <button type="button" className="sw-session-cta" onClick={() => onViewChange({ ...view, filter: "all", query: "" })}>Clear filters</button>
      </div> : <ul ref={list} className={display === "cards" ? "sw-session-cards" : "sw-session-rows"} aria-label="Sessions" onKeyDown={moveFocus}>
        {visible.map((row) => display === "cards" ? renderCard(row) : renderRow(row))}
      </ul>}
    </div>
  </div>;
}
