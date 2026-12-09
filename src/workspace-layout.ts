/** The three workspace panels: the orchestrator chat, the session list, and the selected session's conversation. */
export type PanelId = "orchestrator" | "sessions" | "conversation";
/**
 * How much room a panel gets. `rail` is a slim strip that keeps the panel's contents mounted, so drafts, scroll and
 * filters survive; `hidden` is used only on narrow screens, where one panel shows at a time.
 */
export type PanelSize = "hidden" | "rail" | "compact" | "dominant" | "full";

/**
 * The emphasised panel names the mode: `sessions` is the overview, `conversation` the selected chat, and
 * `orchestrator` the orchestrator chat. `focused` gives that panel most of the screen. `collapsed` records the panels
 * the user folded to a rail; the emphasised panel is never collapsed.
 */
export type PanelLayout = { emphasis: PanelId; focused: boolean; collapsed: Record<PanelId, boolean> };

export const panelIds: readonly PanelId[] = ["orchestrator", "sessions", "conversation"];

export const defaultLayout: PanelLayout = {
  emphasis: "sessions", focused: false, collapsed: { orchestrator: false, sessions: false, conversation: false },
};

/** Restores a saved layout, falling back to the overview for anything it cannot read. */
export function readLayout(value: unknown): PanelLayout {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultLayout;
  const saved = value as Partial<PanelLayout>;
  const emphasis = panelIds.includes(saved.emphasis as PanelId) ? saved.emphasis as PanelId : defaultLayout.emphasis;
  const collapsed = Object.fromEntries(panelIds.map((id) =>
    [id, id !== emphasis && saved.collapsed?.[id] === true])) as Record<PanelId, boolean>;
  return { emphasis, focused: saved.focused === true, collapsed };
}

/** Makes a panel the main one, unfolding it. */
export function emphasize(layout: PanelLayout, id: PanelId, focused = false): PanelLayout {
  return { emphasis: id, focused, collapsed: { ...layout.collapsed, [id]: false } };
}

/** Folds a panel to its rail; folding the main panel hands emphasis to the session list, or from it to the chat. */
export function collapse(layout: PanelLayout, id: PanelId, hasConversation: boolean): PanelLayout {
  const collapsed = { ...layout.collapsed, [id]: true };
  if (layout.emphasis !== id) return { ...layout, collapsed };
  const next: PanelId = id !== "sessions" ? "sessions" : hasConversation ? "conversation" : "orchestrator";
  return { emphasis: next, focused: false, collapsed: { ...collapsed, [next]: false } };
}

export type LayoutSpace = {
  /** Below this the workspace shows one panel at a time. */
  narrow: boolean;
  /** Wide enough to keep the orchestrator beside a dominant conversation and a compact list. */
  wide: boolean;
};

/** The size of each panel for a layout. Exactly one panel is dominant or full. */
export function panelSizes(layout: PanelLayout, space: LayoutSpace): Record<PanelId, PanelSize> {
  const { emphasis, focused, collapsed } = layout;
  if (space.narrow) {
    return Object.fromEntries(panelIds.map((id) => [id, id === emphasis ? "full" : "hidden"])) as Record<PanelId, PanelSize>;
  }
  if (focused) {
    return Object.fromEntries(panelIds.map((id) => [id, id === emphasis ? "full" : "rail"])) as Record<PanelId, PanelSize>;
  }
  const sizes: Record<PanelId, PanelSize> = {
    sessions: "compact",
    orchestrator: emphasis === "conversation" && !space.wide ? "rail" : "compact",
    conversation: "rail",
  };
  sizes[emphasis] = "dominant";
  for (const id of panelIds) if (id !== emphasis && collapsed[id]) sizes[id] = "rail";
  return sizes;
}

/** Widths in pixels the user dragged compact panels to; a panel without one uses its default width. */
export type PanelWidths = Partial<Record<PanelId, number>>;

export const minPanelWidth = 240;
/** The leading panel always keeps at least this much room while another panel is resized. */
export const minDominantWidth = 360;

export function readPanelWidths(value: unknown): PanelWidths {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(panelIds.flatMap((id) => {
    const width = (value as Record<string, unknown>)[id];
    return typeof width === "number" && Number.isFinite(width) && width >= minPanelWidth ? [[id, Math.round(width)]] : [];
  }));
}

/**
 * The panel a divider resizes, and the direction that grows it. A divider moves a compact panel's edge: the compact
 * panel on its left, or else the compact panel on its right when the leading panel is on the left. Rails, focused
 * panels and narrow screens have nothing to resize.
 */
export function resizeTarget(sizes: Record<PanelId, PanelSize>, left: PanelId, right: PanelId): { id: PanelId; sign: 1 | -1 } | undefined {
  const resizable = (size: PanelSize) => size === "compact" || size === "dominant";
  if (sizes[left] === "compact" && resizable(sizes[right])) return { id: left, sign: 1 };
  if (sizes[right] === "compact" && sizes[left] === "dominant") return { id: right, sign: -1 };
  return undefined;
}

/** Keeps a dragged width between the minimum and what leaves the leading panel its minimum. */
export function clampPanelWidth(width: number, current: number, dominant: number) {
  const max = Math.max(minPanelWidth, current + dominant - minDominantWidth);
  return Math.round(Math.max(minPanelWidth, Math.min(max, width)));
}

/**
 * The grid column for each size; the dominant and full panels take the rest of the row. A compact panel uses the
 * width the user dragged it to (`--panel-width-<id>`), capped so a smaller window still has room for the rest.
 */
export function panelColumn(id: PanelId, size: PanelSize) {
  if (size === "hidden") return "0px";
  if (size === "rail") return "var(--panel-rail-width)";
  if (size === "compact") {
    const fallback = id === "sessions" ? "var(--panel-compact-list)" : "var(--panel-compact-chat)";
    return `min(var(--panel-width-${id}, ${fallback}), 60vw)`;
  }
  return "minmax(0, 1fr)";
}
