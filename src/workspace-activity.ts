// The flight log's entries: what each top-level task needs from the user, or its latest update.
import type { ActivityEvent } from "./workspace-flight-log.ts";
import type { Agent } from "./workspace-snapshot.ts";
import { needsUserInput } from "./workspace-status.ts";

type Activity = { agent: Agent; messageId?: string; text: string };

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

export function flightLogEvents(agents: Agent[]): ActivityEvent[] {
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
