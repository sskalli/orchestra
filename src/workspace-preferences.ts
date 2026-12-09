import { readFlightLog } from "./workspace-flight-log.ts";
import type { FlightLog } from "./workspace-flight-log.ts";
import type { ProjectFilter } from "./workspace-project-filter.ts";
import { readLayout, readPanelWidths } from "./workspace-layout.ts";
import type { PanelLayout, PanelWidths } from "./workspace-layout.ts";
import { readSessionListView } from "./workspace-session-summary.ts";
import type { SessionListView } from "./workspace-session-summary.ts";

export type ComposerSizes = { agent?: number };

type View = { selectedId: string | null; drafts: Record<string, string> };
/** How the center shows sessions. */
export type CenterView = "list" | "cards";

export function workspacePreferences(projectPath: string, mode: "demo" | "codex" | "claude", modelProvider = "openai") {
  const customProvider = mode === "codex" && modelProvider !== "openai";
  const key = customProvider
    ? `orchestra:workspace:v1:codex-provider:${modelProvider}:${projectPath}`
    : `orchestra:workspace:v1:${mode}:${projectPath}`;

  function read(name: string): unknown {
    try {
      const value = localStorage.getItem(`${key}:${name}`);
      return JSON.parse(value ?? "null");
    } catch {
      return null;
    }
  }

  function write(name: string, value: unknown) {
    try {
      localStorage.setItem(`${key}:${name}`, JSON.stringify(value));
      return true;
    } catch {
      window.dispatchEvent(new Event("orchestra-storage-unavailable"));
      return false;
    }
  }

  let unsavedFlightLog: FlightLog | undefined;
  const readLatestFlightLog = () => unsavedFlightLog ?? readFlightLog(read("flight-log"));

  return {
    readView(): View {
      const value = read("view") as Partial<View> | null;
      const drafts = value?.drafts;
      return {
        selectedId: typeof value?.selectedId === "string" ? value.selectedId : null,
        drafts: drafts && typeof drafts === "object" && !Array.isArray(drafts)
          ? Object.fromEntries(Object.entries(drafts).filter(([, draft]) => typeof draft === "string"))
          : {},
      };
    },
    writeView: (view: View) => write("view", view),
    /** How far the Inbox of earlier versions was read; entries up to it stay seen. */
    readInboxReadSequence(): number {
      const value = read("inbox-read-sequence");
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    },
    /** The Inbox sequence each task's chat was last open at, so its notifications count as seen. */
    readInboxAcknowledged(): Record<string, number> {
      const value = read("inbox-acknowledged");
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter(([, sequence]) => Number.isSafeInteger(sequence)));
    },
    writeInboxAcknowledged: (acknowledged: Record<string, number>) => write("inbox-acknowledged", acknowledged),
    readFlightLog: readLatestFlightLog,
    async updateFlightLog(update: (log: FlightLog) => FlightLog) {
      function commit() {
        const current = readLatestFlightLog();
        const next = update(current);
        if (next !== current) unsavedFlightLog = write("flight-log", next) ? undefined : next;
        return next;
      }
      return navigator.locks ? navigator.locks.request(`${key}:flight-log`, commit) : commit();
    },
    subscribeFlightLog(listener: (log: FlightLog) => void) {
      const onStorage = (event: StorageEvent) => {
        if (event.key === `${key}:flight-log` || event.key === null) listener(readLatestFlightLog());
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    },
    /** Which panel leads, whether it is focused, and which panels are folded to a rail. */
    readLayout: () => readLayout(read("layout")),
    writeLayout: (layout: PanelLayout) => { write("layout", layout); },
    /** Widths the user dragged compact panels to. */
    readPanelWidths: () => readPanelWidths(read("panel-widths")),
    writePanelWidths: (widths: PanelWidths) => { write("panel-widths", widths); },
    readSessionList: () => readSessionListView(read("session-list")),
    writeSessionList: (view: SessionListView) => { write("session-list", view); },
    readCenterView: (): CenterView => read("center-view") === "cards" ? "cards" : "list",
    writeCenterView: (view: CenterView) => { write("center-view", view); },
    readComposers(): ComposerSizes {
      const value = read("composers") as ComposerSizes | null;
      const size = (entry: unknown) => typeof entry === "number" && Number.isFinite(entry) && entry > 0 ? entry : undefined;
      return { agent: size(value?.agent) };
    },
    writeComposers: (sizes: ComposerSizes) => write("composers", sizes),
    readDiffWidth(): number | undefined {
      const value = read("diff-width");
      return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
    },
    writeDiffWidth: (width: number) => { write("diff-width", width); },
    /** The session list's project filter; check it against the current projects with normalizeProjectFilter. */
    readProjectFilter: () => read("project-filter"),
    writeProjectFilter: (filter: ProjectFilter) => { write("project-filter", filter); },
  };
}
