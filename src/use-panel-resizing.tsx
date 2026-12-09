import { useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent, RefObject } from "react";
import { clampPanelWidth, minPanelWidth, resizeTarget } from "./workspace-layout.ts";
import type { PanelId, PanelSize, PanelWidths } from "./workspace-layout.ts";
import { panelTitles } from "./workspace-panels.tsx";

type WidthPreferences = { readPanelWidths(): PanelWidths; writePanelWidths(widths: PanelWidths): void };
type Drag = { pointerId: number; id: PanelId; sign: 1 | -1; start: number; width: number; dominant: number };

const property = (id: PanelId) => `--panel-width-${id}` as const;

/** The grid caps a compact panel at 60% of the window (see panelColumn), so a stored width never exceeds it. */
const capped = (width: number) => Math.min(width, Math.round(window.innerWidth * .6));

function measure(id: PanelId) {
  return document.getElementById(`workspace-panel-${id}`)?.getBoundingClientRect().width ?? 0;
}

/** The panel's width without the column animation: its saved width when it has one, capped as the grid caps it. */
function settledWidth(id: PanelId, saved: PanelWidths) {
  const width = saved[id];
  return width === undefined ? measure(id) : capped(width);
}

/**
 * Dragging the divider between two panels sets the compact panel's width; the leading panel takes the rest. Widths
 * are kept per panel and apply whenever that panel is compact. Arrow keys resize too, and a double click resets.
 */
export function usePanelResizing(preferences: WidthPreferences, sizes: Record<PanelId, PanelSize>, bodyRef: RefObject<HTMLElement | null>) {
  const [widths, setWidths] = useState(preferences.readPanelWidths);
  const widthsRef = useRef(widths);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<Drag | null>(null);
  const frame = useRef<number | null>(null);
  const pending = useRef<{ id: PanelId; width: number } | null>(null);

  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);

  function commit(next: PanelWidths) {
    widthsRef.current = next;
    setWidths(next);
    preferences.writePanelWidths(next);
  }

  function dominantWidth(id: PanelId) {
    const dominant = (Object.keys(sizes) as PanelId[]).find((panel) => panel !== id && sizes[panel] === "dominant");
    return dominant ? measure(dominant) : 0;
  }

  // Previews the drag through the grid's custom property instead of re-rendering the workspace on every move.
  function flush() {
    frame.current = null;
    if (!pending.current) return;
    bodyRef.current?.style.setProperty(property(pending.current.id), `${pending.current.width}px`);
  }

  function handle(left: PanelId, right: PanelId) {
    const target = resizeTarget(sizes, left, right);
    if (!target) return null;
    const { id, sign } = target;
    const current = widths[id] ?? Math.round(measure(id));
    const label = `Resize ${panelTitles[id]}`;

    const start = (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      const width = settledWidth(id, widthsRef.current);
      drag.current = { pointerId: event.pointerId, id, sign, start: event.clientX, width, dominant: dominantWidth(id) + measure(id) - width };
      setResizing(true);
    };
    const move = (event: PointerEvent<HTMLDivElement>) => {
      const active = drag.current;
      if (!active || active.pointerId !== event.pointerId) return;
      const width = capped(clampPanelWidth(active.width + active.sign * (event.clientX - active.start), active.width, active.dominant));
      pending.current = { id: active.id, width };
      event.currentTarget.setAttribute("aria-valuenow", String(width));
      if (frame.current === null) frame.current = requestAnimationFrame(flush);
    };
    const end = (event: PointerEvent<HTMLDivElement>) => {
      if (drag.current?.pointerId !== event.pointerId) return;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      flush();
      const result = pending.current;
      drag.current = null;
      pending.current = null;
      setResizing(false);
      if (result) commit({ ...widthsRef.current, [result.id]: result.width });
    };
    const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 64 : 16;
      const delta = { ArrowLeft: -step, ArrowRight: step }[event.key];
      if (delta === undefined && event.key !== "Home" && event.key !== "End") return;
      event.preventDefault();
      const width = settledWidth(id, widthsRef.current);
      // Mid-animation, what the panel has not yet taken is still the leading panel's.
      const dominant = dominantWidth(id) + measure(id) - width;
      const next = event.key === "Home" ? minPanelWidth : event.key === "End" ? Infinity : width + sign * delta!;
      commit({ ...widthsRef.current, [id]: capped(clampPanelWidth(next, width, dominant)) });
    };
    const reset = () => {
      const { [id]: _removed, ...rest } = widthsRef.current;
      bodyRef.current?.style.removeProperty(property(id));
      commit(rest);
    };

    return <div className="sw-panel-resize" role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label={label} title={`${label} (double-click to reset)`} aria-controls={`workspace-panel-${id}`}
      aria-valuemin={minPanelWidth} aria-valuenow={current}
      onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onKeyDown={keyboard} onDoubleClick={reset} />;
  }

  const style = Object.fromEntries(Object.entries(widths).map(([id, width]) =>
    [property(id as PanelId), `${width}px`])) as CSSProperties;
  return { style, resizing, handle };
}
