import { LuArchive, LuLayoutGrid, LuList, LuMessageSquare, LuMessagesSquare, LuPlus, LuTriangleAlert } from "react-icons/lu";
import { agentAppearance } from "./workspace-agent-appearance.ts";
import { documentIcon, documentTitle, effectiveAgentStatus, needsUserInput } from "./workspace-status.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceChat } from "./workspace-chat.tsx";
import { restoredDraft } from "./workspace-chat-recovery.ts";
import { watchEventStream } from "./workspace-event-stream.ts";
import { latestUnseenAlert, recordFlightLog, unreadInbox } from "./workspace-flight-log.ts";
import type { ActivityEvent } from "./workspace-flight-log.ts";
import { workspacePreferences } from "./workspace-preferences.ts";
import type { CenterView } from "./workspace-preferences.ts";
import { TaskLifecycleDialog } from "./workspace-task-dialogs.tsx";
import { NewSessionComposer } from "./workspace-new-session.tsx";
import { ModelPicker } from "./workspace-model-picker.tsx";
import type { ModelChange } from "./workspace-model-picker.tsx";
import { DiffPanel, DiffToggle, DiffViewSwitch, useDiffPanel } from "./workspace-diff-panel.tsx";
import type { WorkspaceRuntime } from "./workspace-runtime.ts";
import { createTask, send } from "./workspace-commands.ts";
import { filterAgentsByProject, isProjectChecked, normalizeProjectFilter, projectFilterLabel, toggleProject, workspaceFilter } from "./workspace-project-filter.ts";
import type { ProjectFilter } from "./workspace-project-filter.ts";
import { collapse, emphasize, panelColumn, panelIds, panelSizes } from "./workspace-layout.ts";
import type { LayoutSpace, PanelId, PanelLayout } from "./workspace-layout.ts";
import { usePanelResizing } from "./use-panel-resizing.tsx";
import { PanelControls, PanelHeader, PanelTabs, panelShortcuts, WorkspacePanel } from "./workspace-panels.tsx";
import { SessionList } from "./workspace-session-list.tsx";
import { sessionRows } from "./workspace-session-summary.ts";
import type { SessionListView } from "./workspace-session-summary.ts";
import { OrchestratorStart } from "./workspace-orchestrator.tsx";
import "./workspace.css";

type DesktopAlert = NonNullable<ReturnType<typeof latestUnseenAlert>>;

declare global {
  interface Window {
    /** Present only in the Orchestra desktop app. */
    orchestraDesktop?: {
      setAttention(count: number, latest?: DesktopAlert): void;
      onOpenAgent(callback: (agentId: string, messageId?: string) => void): () => void;
    };
  }
}

type Snapshot = ReturnType<WorkspaceRuntime["snapshot"]>;
type UsageTotals = NonNullable<Snapshot["usage"]>["total"];
type Agent = Snapshot["agents"][number];
type Activity = { agent: Agent; messageId?: string; text: string };

const formatTokens = new Intl.NumberFormat().format;

function usageLabel(usage: UsageTotals | undefined, label: string) {
  if (!usage?.tokens) return `${label}: Unknown`;
  const partial = usage.partialTurns > 0 || usage.unknownTurns > 0;
  return `${label}: ${formatTokens(usage.tokens.totalTokens)}${partial ? " (partial)" : ""}`;
}

function WorkspaceUsage({ usage }: { usage: NonNullable<Snapshot["usage"]> }) {
  const { tokens, observedTurns, partialTurns, unknownTurns } = usage.total;
  return <details className="sw-usage-menu">
    <summary>Token usage</summary>
    <div className="sw-usage-details" role="region" aria-label="Workspace token usage">
      <strong>{usageLabel(usage.total, "Workspace tokens")}</strong>
      <p>{observedTurns + partialTurns + unknownTurns === 0 ? "No turns recorded" : [
        `${formatTokens(observedTurns)} measured`,
        partialTurns > 0 && `${formatTokens(partialTurns)} partial`,
        unknownTurns > 0 && `${formatTokens(unknownTurns)} unknown`,
        "turn coverage",
      ].filter(Boolean).join(" · ")}</p>
      {tokens && <dl>
        <dt>Input</dt><dd>{formatTokens(tokens.inputTokens)}</dd>
        <dt>Cached input</dt><dd>{formatTokens(tokens.cachedInputTokens)}</dd>
        {tokens.cacheWriteInputTokens !== undefined && <>
          <dt>Cache write</dt><dd>{formatTokens(tokens.cacheWriteInputTokens)}</dd>
        </>}
        <dt>Output</dt><dd>{formatTokens(tokens.outputTokens)}</dd>
        <dt>Reasoning output</dt><dd>{formatTokens(tokens.reasoningOutputTokens)}</dd>
        {usage.unattributedTokens && <>
          <dt>Unattributed</dt><dd>{formatTokens(usage.unattributedTokens.totalTokens)}</dd>
        </>}
      </dl>}
      {usage.issue
        ? <p className="sw-usage-issue" role="status">{usage.issue}</p>
        : <a href="/api/usage" download="orchestra-usage.json">Download usage JSON</a>}
    </div>
  </details>;
}

function providerLabel({ name, state }: Snapshot["provider"]) {
  const engine = name === "claude" ? "Claude" : "Codex";
  return {
    demo: "Demo mode",
    connecting: `Connecting to ${engine}`,
    ready: `${engine} connected`,
    "signed-out": `${engine} sign-in required`,
    error: `${engine} unavailable`,
    "usage-limit": `${engine} usage limit`,
  }[state];
}

function Mark() {
  return <svg className="sw-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2"
    aria-hidden="true" focusable="false">
    <ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(-30 12 12)" />
    <ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(30 12 12)" />
    <circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none" />
  </svg>;
}

function Folder() {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v1M3 7v11a1 1 0 0 0 1 1h14.5a1 1 0 0 0 1-.8l2.1-7a1 1 0 0 0-1-1.2H7a1 1 0 0 0-1 .8L4 18" /></svg>;
}

function attention(agent: Agent): Activity[] {
  const requests = agent.messages.flatMap((message) => needsUserInput(message)
    ? [{ agent, messageId: message.id, text: message.text.split("\n", 1)[0].slice(0, 160) }] : []);
  if (requests.length) return requests;
  if (agent.status === "attention" || agent.status === "error") {
    const message = agent.messages.findLast((entry) => entry.state === "failed" || entry.role === "system");
    return [{ agent, messageId: message?.id, text: message?.text ?? (agent.status === "error" ? "Run failed" : "Needs your response") }];
  }
  return [];
}

function activityFor(agents: Agent[], id: string) {
  const ids = new Set([id]);
  let size = 0;
  while (size !== ids.size) {
    size = ids.size;
    for (const agent of agents) {
      if (agent.parentId && ids.has(agent.parentId)) ids.add(agent.id);
    }
  }
  return agents.filter((agent) => !agent.archivedAt && ids.has(agent.id)).flatMap(attention);
}

const activityStatus = {
  idle: ["Idle", "notice"], working: ["Working", "working"], attention: ["Needs attention", "attention"],
  done: ["Complete", "done"],
  error: ["Failed", "error"], notice: ["Update available", "notice"],
} as const;

function flightLogEvents(agents: Agent[]): ActivityEvent[] {
  const activeAgents = agents.filter((agent) => !agent.archivedAt);
  const activeIds = new Set(activeAgents.map(({ id }) => id));
  return activeAgents.filter((agent) => !agent.parentId || !activeIds.has(agent.parentId)).flatMap((root): ActivityEvent[] => {
    const agentName = root.name;
    const actions = activityFor(agents, root.id);
    if (actions.length) return actions.map(({ agent, messageId, text }) => {
      const [status, tone] = activityStatus[agent.status];
      const source = agent.messages.find(({ id }) => id === messageId);
      return { id: `${root.id}:${agent.id}:${messageId ?? "status"}`, agentName,
        status: tone === "error" ? status : "Needs attention", tone: tone === "error" ? tone : "attention",
        text: source?.text ?? text, agentId: agent.id, messageId,
        needsInput: source ? needsUserInput(source) : false };
    });
    const [status, tone] = activityStatus[root.status];
    const message = root.messages.findLast((entry) => entry.role !== "user" && !entry.state && Boolean(entry.text.trim()));
    return [{ id: root.id, agentName, status, tone,
      text: message?.text ?? root.goal ?? "Open the conversation for details.",
      agentId: root.id, messageId: message?.id }];
  });
}

function usePageVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

function Workspace() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    return watchEventStream({
      onSnapshot: (data) => setSnapshot(JSON.parse(data) as Snapshot),
      onConnected: setConnected,
    }, { open: () => new EventSource("/api/events"), network: window, page: document });
  }, []);

  if (!snapshot) {
    return <main className="sw-loading"><Mark /><span>Connecting to Orchestra…</span></main>;
  }

  const mode = snapshot.provider.state === "demo" ? "demo" : snapshot.provider.name;
  return <WorkspaceView key={JSON.stringify([snapshot.workspaceKey, mode, snapshot.modelProvider])} snapshot={snapshot} connected={connected} mode={mode} />;
}

/** Re-renders every 30 seconds so relative times in the session list stay current. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Narrow screens show one panel at a time; wide ones keep the orchestrator beside an open conversation. */
function useLayoutSpace(): LayoutSpace {
  const read = () => ({ narrow: window.innerWidth < 900, wide: window.innerWidth >= 1500 });
  const [space, setSpace] = useState(read);
  useEffect(() => {
    const update = () => setSpace((current) => {
      const next = read();
      return current.narrow === next.narrow && current.wide === next.wide ? current : next;
    });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return space;
}

const orchestratorDraftKey = "orchestrator:new";

function WorkspaceView({ snapshot, connected, mode }: { snapshot: Snapshot; connected: boolean; mode: "demo" | "codex" | "claude" }) {
  const { project, provider } = snapshot;
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  useEffect(() => {
    const onFailure = () => setStorageUnavailable(true);
    window.addEventListener("orchestra-storage-unavailable", onFailure);
    return () => window.removeEventListener("orchestra-storage-unavailable", onFailure);
  }, []);
  const agents = useMemo(() => snapshot.agents.map((agent) => ({ ...agent, status: effectiveAgentStatus(agent) })), [snapshot.agents]);
  const [preferences] = useState(() => workspacePreferences(snapshot.workspaceKey, mode, snapshot.modelProvider));
  const [saved] = useState(preferences.readView);
  const [composerSizes, setComposerSizes] = useState(preferences.readComposers);
  const composerSizesRef = useRef(composerSizes);
  const [layout, setLayoutState] = useState(preferences.readLayout);
  const [centerView, setCenterViewState] = useState(preferences.readCenterView);
  const [listView, setListViewState] = useState(preferences.readSessionList);
  const space = useLayoutSpace();
  const now = useNow();
  const [inboxReadSequence] = useState(preferences.readInboxReadSequence);
  const [inboxAcknowledged, setInboxAcknowledged] = useState(preferences.readInboxAcknowledged);
  const [flightLog, setFlightLog] = useState(preferences.readFlightLog);
  const [selectedId, setSelectedId] = useState(saved.selectedId);
  const [drafts, setDrafts] = useState(saved.drafts);
  const draftsRef = useRef(saved.drafts);
  const draftRevisions = useRef<Record<string, number>>({});
  const [focus, setFocus] = useState<{ id?: string; count: number }>({ count: 0 });
  const [orchestratorFocus, setOrchestratorFocus] = useState<{ id?: string; count: number }>({ count: 0 });
  const [projectDetails, setProjectDetails] = useState(false);
  // The repositories found in the workspace folders, so a folder of checkouts lists each of them.
  const filterProjects = snapshot.repositories?.length ? snapshot.repositories : snapshot.projects;
  const projectIds = filterProjects.map(({ id }) => id);
  const [savedProjectFilter, setSavedProjectFilter] = useState(preferences.readProjectFilter);
  // Checked against the current projects on every render, so removed projects drop out of a saved filter.
  const projectFilter = normalizeProjectFilter(savedProjectFilter, projectIds);
  const orchestrator = agents.find((agent) => agent.orchestrator && !agent.archivedAt);
  function changeProjectFilter(next: ProjectFilter) {
    setSavedProjectFilter(next);
    preferences.writeProjectFilter(next);
    // The open chat closes when its task leaves the list. Opening a hidden task from a notification still works afterwards.
    const open = agents.find((agent) => agent.id === selectedId);
    if (open && !open.archivedAt && !newTaskOpen &&
        !filterAgentsByProject(agents.filter((agent) => !agent.archivedAt), next).some((agent) => agent.id === open.id)) {
      select(null);
    }
  }
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const selected = agents.find((agent) => agent.id === selectedId && agent.id !== orchestrator?.id);
  const hasConversation = newTaskOpen || Boolean(selected);
  const sizes = panelSizes(layout, space);
  const bodyRef = useRef<HTMLElement>(null);
  const panelWidths = usePanelResizing(preferences, sizes, bodyRef);
  const [newTaskId, setNewTaskId] = useState<string>();
  const [lifecycle, setLifecycle] = useState<{ action: "archive" | "restore" | "delete"; agentId: string }>();
  const chatWindowRef = useRef<HTMLElement>(null);
  const diff = useDiffPanel(preferences, chatWindowRef, !newTaskOpen && Boolean(selected) && sizes.conversation !== "rail");
  const archivedToggle = useRef<HTMLButtonElement>(null);

  function setLayout(update: (current: PanelLayout) => PanelLayout) {
    setLayoutState((current) => {
      const next = update(current);
      preferences.writeLayout(next);
      return next;
    });
  }
  function setCenterView(view: CenterView) {
    setCenterViewState(view);
    preferences.writeCenterView(view);
  }
  function setListView(view: SessionListView) {
    setListViewState(view);
    preferences.writeSessionList(view);
  }

  useEffect(() => {
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      document.querySelectorAll<HTMLDetailsElement>(".sw-usage-menu[open], .sw-provider-detail[open]").forEach((menu) => {
        if (!menu.contains(target)) menu.open = false;
      });
      if (!target.closest(".sw-project-menu")) setProjectDetails(false);
      if (!target.closest(".sw-archive-list, .sw-archived-toggle")) setArchiveOpen(false);
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : undefined;
      const menu = target?.closest<HTMLDetailsElement>(".sw-usage-menu[open], .sw-provider-detail[open]") ??
        document.querySelector<HTMLDetailsElement>(".sw-usage-menu[open], .sw-provider-detail[open]");
      const projectTrigger = document.querySelector<HTMLButtonElement>(".sw-project-button[aria-expanded='true']");
      if (menu) {
        menu.open = false;
        menu.querySelector("summary")?.focus();
        event.stopPropagation();
      } else if (projectTrigger) {
        setProjectDetails(false);
        projectTrigger.focus();
        event.stopPropagation();
      } else if (archivedToggle.current?.getAttribute("aria-expanded") === "true") {
        setArchiveOpen(false);
        archivedToggle.current?.focus();
        event.stopPropagation();
      }
    };
    // Capture also catches clicks that panel controls handle locally.
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("click", dismissOutside, true);
    document.addEventListener("keydown", dismissOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("click", dismissOutside, true);
      document.removeEventListener("keydown", dismissOnEscape, true);
    };
  }, []);

  // Ctrl+Alt+1, 2 and 3 bring a panel forward and move focus into it.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) return;
      const id = (Object.keys(panelShortcuts) as PanelId[]).find((panel) => event.code === `Digit${panelShortcuts[panel]}`);
      if (!id) return;
      event.preventDefault();
      showPanel(id);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!newTaskId) return;
    if (!newTaskOpen) {
      setNewTaskId(undefined);
      return;
    }
    if (!snapshot.agents.some((agent) => agent.id === newTaskId)) return;
    setNewTaskOpen(false);
    setSelectedId(newTaskId);
    setFocus((previous) => ({ count: previous.count + 1 }));
    setNewTaskId(undefined);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".sw-panel--conversation .chat-composer textarea")?.focus());
  }, [snapshot.agents, newTaskId, newTaskOpen]);

  useEffect(() => {
    if (selectedId && !snapshot.agents.some((agent) => agent.id === selectedId)) setSelectedId(null);
  }, [snapshot.agents, selectedId]);

  useEffect(() => {
    preferences.writeView({ selectedId, drafts: draftsRef.current });
  }, [preferences, selectedId, drafts]);

  useEffect(() => {
    const persist = () => preferences.writeView({ selectedId, drafts: draftsRef.current });
    window.addEventListener("pagehide", persist);
    return () => window.removeEventListener("pagehide", persist);
  }, [preferences, selectedId]);

  // A usage limit is reported in each chat with a way to try again; it never disables sending.
  const blocked = !connected || !["ready", "demo", "usage-limit"].includes(provider.state);
  const providerNotice = connected && provider.state === "usage-limit"
    ? provider.message ?? providerLabel(provider) : undefined;
  const blockedReason = !connected ? "Reconnecting to the local workspace…" : provider.message ?? providerLabel(provider);
  const projectName = project.name;
  // Workspace-level detail (sign-in steps, save or load failures, usage limits) stays readable without hovering.
  const providerDetail = connected && provider.message && (blocked || provider.state === "usage-limit") ? provider.message : undefined;
  const storageMessage = "Browser storage is unavailable. Drafts and layout changes may not survive reload.";
  const canCreate = mode !== "demo" && !blocked;

  const inboxEvents = useMemo(() => flightLogEvents(agents), [agents]);

  const activeConversations = new Map(agents.filter((agent) => !agent.archivedAt).map((agent) => [agent.id, agent]));
  useEffect(() => preferences.subscribeFlightLog(setFlightLog), [preferences]);

  // Saved tasks are loaded once the engine starts connecting; before that, or after a failed load, the list is empty.
  const tasksLoaded = connected && !["connecting", "error"].includes(provider.state);

  useEffect(() => {
    if (!connected || provider.state === "connecting" || (provider.state === "error" && !agents.length)) return;
    let active = true;
    void preferences.updateFlightLog((previous) => active ? recordFlightLog(previous, inboxEvents, agents) : previous)
      .then((next) => { if (active) setFlightLog(next); });
    return () => { active = false; };
  }, [agents, connected, inboxEvents, preferences, provider.state]);

  // Activity counts as seen once the task's chat was open.
  const rootOf = (agentId: string) => {
    let owner = activeConversations.get(agentId);
    const visited = new Set<string>();
    while (owner?.parentId && !visited.has(owner.id) && activeConversations.has(owner.parentId)) {
      visited.add(owner.id);
      owner = activeConversations.get(owner.parentId);
    }
    return owner?.id;
  };
  const activeConversationKey = [...activeConversations.keys()].join("\n");
  const activeConversationIds = useMemo(() => new Set(activeConversationKey.split("\n")), [activeConversationKey]);
  const unseen = unreadInbox(flightLog, inboxReadSequence, inboxAcknowledged, rootOf);
  const title = documentTitle(unseen.alerts);
  useEffect(() => { document.title = title; }, [title]);
  const icon = documentIcon(unseen.alerts);
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link && link.getAttribute("href") !== icon) link.setAttribute("href", icon);
  }, [icon]);
  // The desktop app mirrors unseen alerts in its badge and tray, and notifies new ones.
  const latestAlert = latestUnseenAlert(flightLog, inboxReadSequence, inboxAcknowledged, rootOf);
  const latestAlertKey = JSON.stringify(latestAlert ?? null);
  useEffect(() => {
    window.orchestraDesktop?.setAttention(unseen.alerts, JSON.parse(latestAlertKey) ?? undefined);
  }, [unseen.alerts, latestAlertKey]);
  // select reads the latest agents through a ref, so the first render's copy stays valid.
  useEffect(() => window.orchestraDesktop?.onOpenAgent((agentId, messageId) => selectRef.current(agentId, messageId)), []);
  // A chat in a background tab, or folded to a rail, has not been seen, so it acknowledges nothing until it shows.
  const pageVisible = usePageVisible();
  const visibleRoots = pageVisible ? [
    selected && !newTaskOpen && !["rail", "hidden"].includes(sizes.conversation) ? rootOf(selected.id) : undefined,
    orchestrator && !["rail", "hidden"].includes(sizes.orchestrator) ? orchestrator.id : undefined,
  ].filter((id): id is string => Boolean(id)) : [];
  const visibleRootKey = visibleRoots.join("\n");
  useEffect(() => {
    const roots = visibleRootKey ? visibleRootKey.split("\n") : [];
    if (!roots.some((root) => (inboxAcknowledged[root] ?? 0) < flightLog.sequence)) return;
    const kept = Object.entries(inboxAcknowledged).filter(([id]) => activeConversationIds.has(id));
    const next = { ...Object.fromEntries(kept), ...Object.fromEntries(roots.map((root) => [root, flightLog.sequence])) };
    setInboxAcknowledged(next);
    preferences.writeInboxAcknowledged(next);
  }, [visibleRootKey, flightLog.sequence, inboxAcknowledged, preferences, activeConversationIds]);


  /** Brings a panel forward and moves keyboard focus into it. */
  function showPanel(id: PanelId) {
    setLayout((current) => emphasize(current, id, current.focused && current.emphasis === id));
    requestAnimationFrame(() => {
      const panel = document.getElementById(`workspace-panel-${id}`);
      const target = panel?.querySelector<HTMLElement>(id === "sessions"
        ? ".sw-session-main[aria-current='true'], .sw-session-main, .sw-session-search input"
        : ".chat-composer textarea:not(:disabled), .chat-agent-title, .new-session textarea");
      target?.focus({ preventScroll: id === "sessions" ? false : true });
    });
  }

  function select(id: string | null, messageId?: string) {
    // The orchestrator keeps its own panel; opening it from a notification brings that panel forward. An archived
    // orchestrator chat opens in the conversation panel like any archived session.
    if (id && id === orchestrator?.id) {
      setOrchestratorFocus((previous) => ({ id: messageId, count: previous.count + 1 }));
      setLayout((current) => emphasize(current, "orchestrator"));
      return;
    }
    setNewTaskOpen(false);
    setSelectedId(id);
    if (id) {
      setLayout((current) => emphasize(current, "conversation", current.focused && current.emphasis === "conversation"));
    } else {
      setLayout((current) => current.emphasis === "conversation" ? emphasize(current, "sessions") : current);
    }
    setFocus((previous) => ({ id: messageId, count: previous.count + 1 }));
  }
  const selectRef = useRef(select);
  selectRef.current = select;

  function openNewSession() {
    setNewTaskOpen(true);
    setLayout((current) => emphasize(current, "conversation"));
  }

  function dismissNewTask() {
    setNewTaskOpen(false);
    if (!selected) setLayout((current) => current.emphasis === "conversation" ? emphasize(current, "sessions") : current);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('button[aria-label="New session"]')?.focus());
  }

  function closeAgent(restoreFocus: boolean) {
    const id = selectedId;
    select(null);
    if (restoreFocus && id) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(
        `.sw-session-main[data-session-id="${CSS.escape(id)}"], [data-agent-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }));
    }
  }

  function closeDiff(restoreFocus: boolean) {
    diff.setOpen(false);
    if (restoreFocus) setTimeout(() => document.querySelector<HTMLButtonElement>(".sw-panel--conversation .sw-diff-toggle")?.focus());
  }

  const archivedAgents = agents.filter((agent) => agent.archivedAt);
  const listedAgents = filterAgentsByProject(agents.filter((agent) => !agent.archivedAt), projectFilter);
  const sessionRowsList = sessionRows(listedAgents, snapshot.usage?.byAgent);
  const filteredOut = projectFilter.mode === "projects" && agents.some((agent) => !agent.archivedAt && !agent.orchestrator)
    && !sessionRowsList.length;
  const listStatus = !tasksLoaded && !agents.length
    ? blocked && connected && provider.state === "error"
      ? { kind: "blocked" as const, message: blockedReason }
      : { kind: "loading" as const, message: connected ? "Loading sessions…" : "Reconnecting to the local workspace…" }
    : filteredOut ? { kind: "filtered" as const,
      message: projectFilter.mode === "projects" && projectFilter.projectIds.length ? "No sessions in the selected projects." : "Select a project to show its sessions." }
    : undefined;

  function subtree(id: string) {
    const ids = new Set([id]);
    let previous = 0;
    while (previous !== ids.size) {
      previous = ids.size;
      for (const agent of agents) if (agent.parentId && ids.has(agent.parentId)) ids.add(agent.id);
    }
    return agents.filter((agent) => ids.has(agent.id));
  }

  function requestLifecycle(action: "archive" | "restore" | "delete", agentId: string) {
    setLifecycle({ action, agentId });
  }

  const lifecycleAgent = agents.find((agent) => agent.id === lifecycle?.agentId);
  const affected = lifecycleAgent ? subtree(lifecycleAgent.id) : [];
  const hasRunning = affected.some((agent) => agent.status === "working" || agent.status === "attention" || agent.lifecycleBusy);

  async function applyLifecycle() {
    if (!lifecycle) return;
    const { action, agentId } = lifecycle;
    await send(action === "archive"
      ? { type: "archive", agentId, stopRunning: hasRunning }
      : { type: action, agentId });

    const ids = new Set(affected.map((agent) => agent.id));
    if (action === "delete") {
      draftsRef.current = Object.fromEntries(Object.entries(draftsRef.current).filter(([id]) => !ids.has(id)));
      setDrafts(draftsRef.current);
    }
    // Archiving or deleting a task closes its open chat, including a child chat of that task.
    if (action !== "restore" && selectedId && ids.has(selectedId)) select(null);
    if (action !== "restore") requestAnimationFrame(() => archivedToggle.current?.focus());
  }

  function setDraft(key: string, value: string) {
    draftsRef.current = { ...draftsRef.current, [key]: value };
    draftRevisions.current[key] = (draftRevisions.current[key] ?? 0) + 1;
    setDrafts((current) => ({ ...current, [key]: value }));
  }

  async function startOrchestrator(text: string, choice: ModelChange) {
    const agentId = await createTask("Orchestrator", { ...choice, orchestrator: true });
    // The chat that replaces the start composer keeps any text the send did not take.
    setDraft(agentId, text);
    setDraft(orchestratorDraftKey, "");
    await send({ type: "send", agentId, text });
    if (draftsRef.current[agentId] === text) setDraft(agentId, "");
  }

  function panelControls(id: PanelId) {
    return <PanelControls id={id} size={sizes[id]} narrow={space.narrow}
      onCollapse={() => setLayout((current) => collapse(current, id, hasConversation))}
      onFocus={() => setLayout((current) => emphasize(current, id, true))}
      onUnfocus={() => setLayout((current) => ({ ...current, focused: false }))} />;
  }

  function renderChat(agent: Agent, options: { headerActions: ReactNode; onClose?: () => void; focus: { id?: string; count: number } }) {
    async function submit(type: "send" | "steer", value: string) {
      const revision = draftRevisions.current[agent.id] ?? 0;
      await send({ type, agentId: agent.id, text: value });
      if ((draftRevisions.current[agent.id] ?? 0) === revision) {
        draftsRef.current = { ...draftsRef.current, [agent.id]: "" };
        setDrafts((current) => (draftRevisions.current[agent.id] ?? 0) === revision && current[agent.id] === value
          ? { ...current, [agent.id]: "" } : current);
      }
    }

    return <WorkspaceChat
      key={agent.id}
      agent={agent}
      onOpenAgent={(id) => select(id)}
      onRename={agent.nativeChild ? undefined : (name) => send({ type: "rename", agentId: agent.id, name })}
      onLifecycle={agent.nativeChild ? undefined : (action) => requestLifecycle(action, agent.id)}
      lifecycleLabels={agent.orchestrator ? { archive: "Start a new orchestrator chat…", delete: "Delete orchestrator chat…" } : undefined}
      headerActions={options.headerActions}
      onResolveProductQuestion={agent.directTask && !agent.nativeChild
        ? (questionId) => send({ type: "resolveProductQuestion", agentId: agent.id, questionId }) : undefined}
      onResolveCommandApproval={agent.directTask && !agent.nativeChild
        ? (requestId, decision) => send({ type: "resolveCommandApproval", agentId: agent.id, requestId, decision })
        : undefined}
      projectLabel={agent.nativeChild && snapshot.projects.length > 1 ? agent.projectId : undefined}
      modelPicker={agent.nativeChild || agent.archivedAt !== undefined ? undefined : <ModelPicker settings={agent.modelSettings}
        busy={agent.status === "working" || Boolean(agent.canCancel)} disabled={Boolean(agent.lifecycleBusy)}
        onChange={(change) => send({ type: "setModel", agentId: agent.id, ...change })} />}
      draft={drafts[agent.id] ?? ""}
      composerHeight={composerSizes.agent}
      onComposerHeightChange={(height) => {
        const next = { ...composerSizesRef.current, agent: height };
        composerSizesRef.current = next;
        preferences.writeComposers(next);
        setComposerSizes(next);
      }}
      onDraftInput={(value) => {
        draftsRef.current = { ...draftsRef.current, [agent.id]: value };
        draftRevisions.current[agent.id] = (draftRevisions.current[agent.id] ?? 0) + 1;
      }}
      onDraftChange={(value) => setDrafts((current) => ({ ...current, [agent.id]: value }))}
      onDraftRestore={(unsent) => {
        const restored = restoredDraft(unsent, draftsRef.current[agent.id] ?? "");
        draftsRef.current = { ...draftsRef.current, [agent.id]: restored };
        draftRevisions.current[agent.id] = (draftRevisions.current[agent.id] ?? 0) + 1;
        setDrafts((current) => ({ ...current, [agent.id]: restored }));
      }}
      onSend={(value) => submit("send", value)}
      onSteer={(value) => submit("steer", value)}
      onEditMessage={agent.directTask && !agent.nativeChild
        ? (messageId, text) => send({ type: "editMessage", agentId: agent.id, messageId, text }) : undefined}
      onDeleteQueuedMessage={agent.directTask && !agent.nativeChild
        ? (messageId) => send({ type: "deleteQueuedMessage", agentId: agent.id, messageId }) : undefined}
      onSteerQueuedMessage={agent.directTask && !agent.nativeChild
        ? (messageId) => send({ type: "steerQueuedMessage", agentId: agent.id, messageId }) : undefined}
      onCancel={() => send({ type: "cancel", agentId: agent.id })}
      onResumeQueue={() => send({ type: "resumeQueue", agentId: agent.id })}
      onClose={options.onClose}
      disabled={blocked || Boolean(agent.unavailableReason) || Boolean(agent.archivedAt) || Boolean(agent.lifecycleBusy)}
      disabledReason={agent.unavailableReason ?? (blocked ? blockedReason : undefined)}
      providerNotice={providerNotice}
      focusMessageId={options.focus.id}
      focusRequest={options.focus.count}
    />;
  }

  const unfocusOnEscape = (id: PanelId) => (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !layout.focused || layout.emphasis !== id || event.defaultPrevented) return;
    event.stopPropagation();
    setLayout((current) => ({ ...current, focused: false }));
  };
  const workingCount = sessionRowsList.filter(({ agent }) => agent.status === "working").length;
  const listAttention = sessionRowsList.filter(({ agent }) => agent.status === "attention" || agent.status === "error").length;

  const centerHeader = <PanelHeader title={<>Sessions <span className="sw-panel-count">{sessionRowsList.length}</span></>}
    controls={panelControls("sessions")}>
    <div className="sw-view-switch" role="group" aria-label="Session view">
      <button type="button" aria-pressed={centerView === "list"} onClick={() => setCenterView("list")} title="List">
        <LuList aria-hidden="true" /><span>List</span></button>
      <button type="button" aria-pressed={centerView === "cards"} onClick={() => setCenterView("cards")} title="Cards">
        <LuLayoutGrid aria-hidden="true" /><span>Cards</span></button>
    </div>
    <button ref={archivedToggle} className="interface-icon-button sw-archived-toggle" type="button" aria-expanded={archiveOpen}
      aria-label={`Archived (${archivedAgents.length})`} title={`Archived (${archivedAgents.length})`}
      onClick={() => setArchiveOpen(!archiveOpen)}><LuArchive aria-hidden="true" strokeWidth={1.5} /></button>
    {canCreate && <button className="interface-icon-button" type="button"
      aria-label="New session" title="New session" onClick={openNewSession}>
      <LuPlus aria-hidden="true" strokeWidth={1.5} />
    </button>}
  </PanelHeader>;

  return (
    <div className="sw-app">
      <header className="sw-header">
        <div className="sw-brand"><Mark /><span>Orchestra</span></div>
        <div className="sw-project-menu" onKeyDown={(event) => {
          if (event.key === "Escape" && projectDetails) {
            event.stopPropagation();
            setProjectDetails(false);
            event.currentTarget.querySelector("button")?.focus();
          }
        }}>
          <button className="sw-project-button" type="button" aria-expanded={projectDetails} aria-controls="workspace-project-list" onClick={() => setProjectDetails(!projectDetails)}><Folder /><span>{projectFilterLabel(projectFilter, projectName)}</span><span className="sw-chevron" aria-hidden="true" /></button>
          {projectDetails && <div id="workspace-project-list" className="sw-project-details">
            <button type="button" className="sw-project-workspace" aria-pressed={projectFilter.mode === "workspace"}
              onClick={() => changeProjectFilter(workspaceFilter)}><strong>Workspace</strong><span>Show every task</span></button>
            <fieldset>
              <legend>Show tasks in</legend>
              {filterProjects.map((entry) => <label key={entry.id}>
                <input type="checkbox" checked={isProjectChecked(projectFilter, entry.id)}
                  onChange={(event) => changeProjectFilter(toggleProject(projectFilter, entry.id, event.target.checked, projectIds))} />
                <span><strong>{entry.id}</strong><span>{entry.path}</span></span>
              </label>)}
            </fieldset>
          </div>}
        </div>
        <div className={`sw-provider sw-provider--${connected ? provider.state : "connecting"}`} role="status"><span aria-hidden="true" />{connected ? providerLabel(provider) : "Reconnecting"}</div>
        {providerDetail && <details className="sw-provider-detail">
          <summary title={providerDetail} aria-label={providerDetail}><LuTriangleAlert aria-hidden="true" /><span>{providerDetail}</span></summary>
          <div className="sw-usage-details" role="note">{providerDetail}</div>
        </details>}
        {storageUnavailable && <span className="sw-storage-issue" role="status" aria-label={storageMessage} title={storageMessage}>
          <LuTriangleAlert aria-hidden="true" /><span>Storage unavailable</span></span>}
        {snapshot.usage && <WorkspaceUsage usage={snapshot.usage} />}
      </header>
      {space.narrow && <PanelTabs active={layout.emphasis} onSelect={showPanel}
        badges={{ sessions: listAttention ? String(listAttention) : undefined }} />}
      <main ref={bodyRef} className={`sw-body${space.narrow ? " is-narrow" : ""}${panelWidths.resizing ? " is-resizing" : ""}`}
        style={{ ...panelWidths.style, gridTemplateColumns: panelIds.map((id) => panelColumn(id, sizes[id])).join(" ") }}>
        <WorkspacePanel id="orchestrator" size={sizes.orchestrator} icon={<LuMessagesSquare strokeWidth={1.5} />}
          onExpand={() => showPanel("orchestrator")} onKeyDown={unfocusOnEscape("orchestrator")}>
          {orchestrator
            ? renderChat(orchestrator, {
              headerActions: panelControls("orchestrator"),
              focus: orchestratorFocus,
            })
            : <OrchestratorStart header={<PanelHeader title="Orchestrator" controls={panelControls("orchestrator")} />}
              draft={drafts[orchestratorDraftKey] ?? ""}
              onDraftChange={(value) => setDraft(orchestratorDraftKey, value)}
              blocked={blocked || mode === "demo"} blockedReason={mode === "demo" ? "The demo has no orchestrator chat to start." : blocked ? blockedReason : undefined}
              onStart={startOrchestrator} />}
        </WorkspacePanel>
        <WorkspacePanel id="sessions" size={sizes.sessions} edge={panelWidths.handle("orchestrator", "sessions")} icon={<LuList strokeWidth={1.5} />}
          badge={listAttention ? { label: String(listAttention), tone: "attention" } : workingCount ? { label: String(workingCount), tone: "working" } : undefined}
          onExpand={() => showPanel("sessions")} onKeyDown={unfocusOnEscape("sessions")}>
          <section className="sw-sessions" aria-label="Sessions">
            {centerHeader}
            <SessionList display={centerView === "cards" ? "cards" : "rows"} rows={sessionRowsList} view={listView} onViewChange={setListView} selectedId={selected?.id ?? null}
                onSelect={(id) => select(id, agents.find((agent) => agent.id === id)?.messages.findLast((message) => message.role !== "user")?.id)}
                onClearSelection={() => { if (selectedId) select(null); }}
                onRename={(id, name) => send({ type: "rename", agentId: id, name })}
                onArchive={(id) => requestLifecycle("archive", id)} onDelete={(id) => requestLifecycle("delete", id)} onCancel={(id) => send({ type: "cancel", agentId: id })}
                now={now} status={listStatus} onNewSession={canCreate ? openNewSession : undefined} disabled={blocked} />
            {archiveOpen && <section className="sw-archive-list" aria-label="Archived agents" onKeyDown={(event) => {
              if (event.key === "Escape") { event.stopPropagation(); setArchiveOpen(false); archivedToggle.current?.focus(); }
            }}>
              <header><strong>Archived agents</strong><button type="button" aria-label="Close archived agents" onClick={() => { setArchiveOpen(false); archivedToggle.current?.focus(); }}>×</button></header>
              {!archivedAgents.length && <p>No archived agents.</p>}
              {archivedAgents.map((agent) => {
                const parent = agents.find((entry) => entry.id === agent.parentId);
                return <article key={agent.id}>
                  <button type="button" onClick={() => { select(agent.id); setArchiveOpen(false); }}>{agentAppearance(agent).displayName}</button>
                  {parent && <small>Parent: {agentAppearance(parent).displayName}</small>}
                  <small>Archived {new Date(agent.archivedAt!).toLocaleString()}</small>
                  {!agent.nativeChild && <div><button type="button" disabled={!connected || agent.lifecycleBusy} onClick={() => requestLifecycle("restore", agent.id)}>Restore</button>
                    <button type="button" disabled={!connected || agent.lifecycleBusy} onClick={() => requestLifecycle("delete", agent.id)}>Delete permanently…</button></div>}
                </article>;
              })}
            </section>}
          </section>
        </WorkspacePanel>
        <WorkspacePanel id="conversation" size={sizes.conversation} edge={panelWidths.handle("sessions", "conversation")} icon={<LuMessageSquare strokeWidth={1.5} />}
          railLabel={newTaskOpen ? "New session" : selected ? agentAppearance(selected).displayName : undefined}
          badge={selected && !newTaskOpen ? { label: "", tone: "muted", dot: selected.status } : undefined}
          onExpand={() => showPanel("conversation")} panelRef={chatWindowRef} style={diff.style}
          attributes={{ "data-diff-layout": diff.open ? diff.layout : undefined }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.stopPropagation();
            if (diff.open) closeDiff(true);
            else if (layout.focused && layout.emphasis === "conversation") setLayout((current) => ({ ...current, focused: false }));
            else if (!newTaskOpen) closeAgent(true);
          }}>
          <div className="sw-conversation" hidden={newTaskOpen} inert={diff.coversChat}>
            {selected
              ? renderChat(selected, {
                headerActions: <>{diff.open && diff.layout !== "floating"
                  ? <DiffViewSwitch tab="chat" onTab={diff.setTab} />
                  : <DiffToggle open={diff.showing} onToggle={diff.toggle} />}{panelControls("conversation")}</>,
                onClose: () => closeAgent(true), focus,
              })
              : <section className="workspace-chat" aria-label="No session selected">
                <PanelHeader title="Conversation" controls={panelControls("conversation")} />
                <div className="sw-panel-empty" role="status">
                  <LuMessageSquare aria-hidden="true" strokeWidth={1.2} />
                  <p><strong>No session selected</strong></p>
                  <p>Pick a session from the list to open its conversation here.</p>
                  {canCreate && <button type="button" className="sw-session-cta" onClick={openNewSession}>New session</button>}
                </div>
              </section>}
          </div>
          <NewSessionComposer open={newTaskOpen} blocked={blocked}
            onCancel={dismissNewTask} onCreate={createTask}
            onSend={(agentId, text) => send({ type: "send", agentId, text })}
            onStarted={setNewTaskId} />
          <DiffPanel agent={selected} open={diff.open} layout={diff.layout} tab={diff.tab} onTab={diff.setTab} resizing={diff.resizing}
            resizeHandle={diff.resizeHandle} onClose={closeDiff} />
        </WorkspacePanel>
      </main>
      <TaskLifecycleDialog action={lifecycle?.action}
        agentName={lifecycleAgent && agentAppearance(lifecycleAgent).displayName}
        affectedCount={affected.length} hasRunning={hasRunning} connected={connected} orchestrator={Boolean(lifecycleAgent?.orchestrator)}
        onDismiss={() => setLifecycle(undefined)} onConfirm={applyLifecycle} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Workspace />);
