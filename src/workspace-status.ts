import type { WorkspaceAgent, WorkspaceMessage } from "./workspace-runtime.ts";

export function needsUserInput(message: WorkspaceMessage) {
  return message.productQuestion?.status === "pending" ||
    message.commandApproval?.status === "pending";
}

export function effectiveAgentStatus(agent: Pick<WorkspaceAgent, "status" | "messages">) {
  return agent.messages.some(needsUserInput) ? "attention" : agent.status;
}

/** The tab title shows how many tasks have failures or requests the user has not seen in their chat. */
export function documentTitle(unseenAlerts: number) {
  return unseenAlerts ? `Orchestra (${unseenAlerts})` : "Orchestra";
}

/** Pinned tabs hide the title, so unseen alerts also mark the tab's icon. */
export function documentIcon(unseenAlerts: number) {
  return unseenAlerts ? "/assets/orchestra-icon-alert.svg" : "/assets/orchestra-icon.svg";
}

/** What a working agent that ended its response still waits for, such as "Waiting for 2 subagents", or undefined. */
export function waitingText(agent: { awaitingSubagents?: number; awaitingCommands?: number }) {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const parts = [agent.awaitingSubagents ? plural(agent.awaitingSubagents, "subagent") : "",
    agent.awaitingCommands ? plural(agent.awaitingCommands, "background command") : ""].filter(Boolean);
  return parts.length ? `Waiting for ${parts.join(" and ")}` : undefined;
}
