// Unseen alerts: records the flight log, marks a task's activity seen once its chat shows, and mirrors what is
// left in the page title, the favicon and the desktop app's badge.
import { useEffect, useMemo, useState } from "react";
import { flightLogEvents } from "./workspace-activity.ts";
import { latestUnseenAlert, recordFlightLog, unreadInbox } from "./workspace-flight-log.ts";
import { usePageVisible } from "./workspace-hooks.ts";
import type { workspacePreferences } from "./workspace-preferences.ts";
import type { Agent, Snapshot } from "./workspace-snapshot.ts";
import { documentIcon, documentTitle } from "./workspace-status.ts";

export function useUnseenAlerts({ preferences, agents, connected, providerState, shownAgentIds }: {
  preferences: ReturnType<typeof workspacePreferences>;
  agents: Agent[];
  connected: boolean;
  providerState: Snapshot["provider"]["state"];
  /** The chats showing on screen; their tasks' activity counts as seen. */
  shownAgentIds: string[];
}) {
  const [inboxReadSequence] = useState(preferences.readInboxReadSequence);
  const [inboxAcknowledged, setInboxAcknowledged] = useState(preferences.readInboxAcknowledged);
  const [flightLog, setFlightLog] = useState(preferences.readFlightLog);
  const inboxEvents = useMemo(() => flightLogEvents(agents), [agents]);

  const activeConversations = new Map(agents.filter((agent) => !agent.archivedAt).map((agent) => [agent.id, agent]));
  useEffect(() => preferences.subscribeFlightLog(setFlightLog), [preferences]);

  useEffect(() => {
    if (!connected || providerState === "connecting" || (providerState === "error" && !agents.length)) return;
    let active = true;
    void preferences.updateFlightLog((previous) => active ? recordFlightLog(previous, inboxEvents, agents) : previous)
      .then((next) => { if (active) setFlightLog(next); });
    return () => { active = false; };
  }, [agents, connected, inboxEvents, preferences, providerState]);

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
  // A chat in a background tab, or folded to a rail, has not been seen, so it acknowledges nothing until it shows.
  const pageVisible = usePageVisible();
  const visibleRoots = pageVisible ? shownAgentIds.map(rootOf).filter((id): id is string => Boolean(id)) : [];
  const visibleRootKey = visibleRoots.join("\n");
  useEffect(() => {
    const roots = visibleRootKey ? visibleRootKey.split("\n") : [];
    if (!roots.some((root) => (inboxAcknowledged[root] ?? 0) < flightLog.sequence)) return;
    const kept = Object.entries(inboxAcknowledged).filter(([id]) => activeConversationIds.has(id));
    const next = { ...Object.fromEntries(kept), ...Object.fromEntries(roots.map((root) => [root, flightLog.sequence])) };
    setInboxAcknowledged(next);
    preferences.writeInboxAcknowledged(next);
  }, [visibleRootKey, flightLog.sequence, inboxAcknowledged, preferences, activeConversationIds]);
}
