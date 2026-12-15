// Token usage as the server records it and the browser shows it.

export const tokenFields = ["totalTokens", "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"] as const;
type TokenField = typeof tokenFields[number];
export type UsageTokens = Record<TokenField, number> & { cacheWriteInputTokens?: number };
export type UsageAttribution = { agentId: string; runId?: string; model?: string };
export type UsageTurn = {
  threadId: string;
  turnId: string;
  attribution?: UsageAttribution;
  tokens: UsageTokens | null;
  partial: boolean;
};
export type UsageTotals = {
  tokens: UsageTokens | null;
  observedTurns: number;
  partialTurns: number;
  unknownTurns: number;
};
export type UsageSummary = {
  total: UsageTotals;
  byAgent: Record<string, UsageTotals>;
  byRun: Record<string, UsageTotals>;
  unattributedTokens: UsageTokens | null;
};
export type UsageSnapshot = UsageSummary & { turns: UsageTurn[] };
