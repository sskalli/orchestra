import type { WorkspaceAgent, WorkspaceMessage } from "./workspace-runtime.ts";

export function needsUserInput(message: WorkspaceMessage) {
  return message.productQuestion?.status === "pending" ||
    message.commandApproval?.status === "pending";
}

export function effectiveAgentStatus(agent: Pick<WorkspaceAgent, "status" | "messages">) {
  return agent.messages.some(needsUserInput) ? "attention" : agent.status;
}

/** The tab title shows how many tasks have failures or requests the user has not seen in the Inbox or their chat. */
export function documentTitle(unseenAlerts: number) {
  return unseenAlerts ? `Orchestra (${unseenAlerts})` : "Orchestra";
}

/** Pinned tabs hide the title, so unseen alerts also mark the tab's icon. */
export function documentIcon(unseenAlerts: number) {
  return unseenAlerts ? "/assets/orchestra-icon-alert.svg" : "/assets/orchestra-icon.svg";
}
