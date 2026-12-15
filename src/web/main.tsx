import { LuArchive, LuLayoutGrid, LuList, LuMessageSquare, LuMessagesSquare, LuPlus } from "react-icons/lu";
import { agentAppearance } from "../shared/agent-appearance.ts";
import { effectiveAgentStatus } from "../shared/status.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceChat } from "./components/chat/chat.tsx";
import { restoredDraft } from "../shared/chat-recovery.ts";
import { watchEventStream } from "./api/event-stream.ts";
import type { latestUnseenAlert } from "./state/flight-log.ts";
import { workspacePreferences } from "./state/preferences.ts";
import type { CenterView } from "./state/preferences.ts";
import { TaskLifecycleDialog } from "./components/sessions/task-dialogs.tsx";
import { NewSessionComposer } from "./components/sessions/new-session.tsx";
import { ModelPicker } from "./components/model-picker.tsx";
import type { ModelChange } from "./components/model-picker.tsx";
import { DiffPanel, DiffToggle, DiffViewSwitch, useDiffPanel } from "./components/diff/diff-panel.tsx";
import { createTask, send } from "./api/commands.ts";
import { filterAgentsByProject, normalizeProjectFilter } from "./state/project-filter.ts";
import type { ProjectFilter } from "./state/project-filter.ts";
import { collapse, emphasize, panelColumn, panelIds, panelSizes } from "./state/layout.ts";
import type { PanelId, PanelLayout } from "./state/layout.ts";
import { usePanelResizing } from "./hooks/use-panel-resizing.tsx";
import { PanelControls, PanelHeader, PanelTabs, panelShortcuts, WorkspacePanel } from "./components/panels.tsx";
import { SessionList } from "./components/sessions/session-list.tsx";
import { sessionRows } from "../shared/session-summary.ts";
import type { SessionListView } from "../shared/session-summary.ts";
import { OrchestratorStart } from "./components/orchestrator.tsx";
import { useUnseenAlerts } from "./hooks/use-unseen-alerts.ts";
import { ArchivedSessions } from "./components/sessions/archived-sessions.tsx";
import { Mark, providerLabel, WorkspaceHeader } from "./components/header.tsx";
import { useLayoutSpace, useNow } from "./hooks/browser.ts";
import type { Agent, Snapshot } from "./state/snapshot.ts";
import "./main.css";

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
  const canCreate = mode !== "demo" && !blocked;

  // Saved tasks are loaded once the engine starts connecting; before that, or after a failed load, the list is empty.
  const tasksLoaded = connected && !["connecting", "error"].includes(provider.state);

  useUnseenAlerts({ preferences, agents, connected, providerState: provider.state, shownAgentIds: [
    ...(selected && !newTaskOpen && !["rail", "hidden"].includes(sizes.conversation) ? [selected.id] : []),
    ...(orchestrator && !["rail", "hidden"].includes(sizes.orchestrator) ? [orchestrator.id] : []),
  ] });
  // select reads the latest agents through a ref, so the first render's copy stays valid.
  useEffect(() => window.orchestraDesktop?.onOpenAgent((agentId, messageId) => selectRef.current(agentId, messageId)), []);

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
      <WorkspaceHeader snapshot={snapshot} connected={connected} projectName={projectName} filterProjects={filterProjects}
        projectFilter={projectFilter} onProjectFilter={changeProjectFilter} projectDetails={projectDetails} setProjectDetails={setProjectDetails}
        providerDetail={providerDetail} storageUnavailable={storageUnavailable} />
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
            {archiveOpen && <ArchivedSessions agents={agents} archivedAgents={archivedAgents} connected={connected} toggle={archivedToggle}
              onClose={() => setArchiveOpen(false)} onOpen={(id) => select(id)} onLifecycle={requestLifecycle} />}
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
