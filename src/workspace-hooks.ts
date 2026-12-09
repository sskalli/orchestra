// Small browser hooks the workspace layout uses.
import { useEffect, useState } from "react";
import type { LayoutSpace } from "./workspace-layout.ts";

export function usePageVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** Re-renders every 30 seconds so relative times in the session list stay current. */
export function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Narrow screens show one panel at a time; wide ones keep the orchestrator beside an open conversation. */
export function useLayoutSpace(): LayoutSpace {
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
