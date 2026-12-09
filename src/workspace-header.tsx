// The workspace header: the project filter, the provider's state, storage problems and token usage.
import { LuTriangleAlert } from "react-icons/lu";
import { isProjectChecked, projectFilterLabel, toggleProject, workspaceFilter } from "./workspace-project-filter.ts";
import type { ProjectFilter } from "./workspace-project-filter.ts";
import type { WorkspaceProject } from "./workspace-projects.ts";
import type { Snapshot } from "./workspace-snapshot.ts";

type UsageTotals = NonNullable<Snapshot["usage"]>["total"];

const formatTokens = new Intl.NumberFormat().format;

function usageLabel(usage: UsageTotals | undefined, label: string) {
  if (!usage?.tokens) return `${label}: Unknown`;
  const partial = usage.partialTurns > 0 || usage.unknownTurns > 0;
  return `${label}: ${formatTokens(usage.tokens.totalTokens)}${partial ? " (partial)" : ""}`;
}

function WorkspaceUsage({ usage }: { usage: NonNullable<Snapshot["usage"]> }) {
  const { tokens, observedTurns, partialTurns, unknownTurns } = usage.total;
  return <details className="sw-usage-menu">
    <summary>Token usage</summary>
    <div className="sw-usage-details" role="region" aria-label="Workspace token usage">
      <strong>{usageLabel(usage.total, "Workspace tokens")}</strong>
      <p>{observedTurns + partialTurns + unknownTurns === 0 ? "No turns recorded" : [
        `${formatTokens(observedTurns)} measured`,
        partialTurns > 0 && `${formatTokens(partialTurns)} partial`,
        unknownTurns > 0 && `${formatTokens(unknownTurns)} unknown`,
        "turn coverage",
      ].filter(Boolean).join(" · ")}</p>
      {tokens && <dl>
        <dt>Input</dt><dd>{formatTokens(tokens.inputTokens)}</dd>
        <dt>Cached input</dt><dd>{formatTokens(tokens.cachedInputTokens)}</dd>
        {tokens.cacheWriteInputTokens !== undefined && <>
          <dt>Cache write</dt><dd>{formatTokens(tokens.cacheWriteInputTokens)}</dd>
        </>}
        <dt>Output</dt><dd>{formatTokens(tokens.outputTokens)}</dd>
        <dt>Reasoning output</dt><dd>{formatTokens(tokens.reasoningOutputTokens)}</dd>
        {usage.unattributedTokens && <>
          <dt>Unattributed</dt><dd>{formatTokens(usage.unattributedTokens.totalTokens)}</dd>
        </>}
      </dl>}
      {usage.issue
        ? <p className="sw-usage-issue" role="status">{usage.issue}</p>
        : <a href="/api/usage" download="orchestra-usage.json">Download usage JSON</a>}
    </div>
  </details>;
}

export function providerLabel({ name, state }: Snapshot["provider"]) {
  const engine = name === "claude" ? "Claude" : "Codex";
  return {
    demo: "Demo mode",
    connecting: `Connecting to ${engine}`,
    ready: `${engine} connected`,
    "signed-out": `${engine} sign-in required`,
    error: `${engine} unavailable`,
    "usage-limit": `${engine} usage limit`,
  }[state];
}

export function Mark() {
  return <svg className="sw-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2"
    aria-hidden="true" focusable="false">
    <ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(-30 12 12)" />
    <ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(30 12 12)" />
    <circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none" />
  </svg>;
}

function Folder() {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v1M3 7v11a1 1 0 0 0 1 1h14.5a1 1 0 0 0 1-.8l2.1-7a1 1 0 0 0-1-1.2H7a1 1 0 0 0-1 .8L4 18" /></svg>;
}

const storageMessage = "Browser storage is unavailable. Drafts and layout changes may not survive reload.";

export function WorkspaceHeader({ snapshot, connected, projectName, filterProjects, projectFilter, onProjectFilter, projectDetails, setProjectDetails, providerDetail, storageUnavailable }: {
  snapshot: Snapshot;
  connected: boolean;
  projectName: string;
  /** The repositories and folders the task list can be filtered by. */
  filterProjects: WorkspaceProject[];
  projectFilter: ProjectFilter;
  onProjectFilter: (filter: ProjectFilter) => void;
  projectDetails: boolean;
  setProjectDetails: (open: boolean) => void;
  /** Workspace-level detail such as sign-in steps or a usage limit, shown without hovering. */
  providerDetail?: string;
  storageUnavailable: boolean;
}) {
  const { provider } = snapshot;
  const projectIds = filterProjects.map(({ id }) => id);
  return (
  <header className="sw-header">
    <div className="sw-brand"><Mark /><span>Orchestra</span></div>
    <div className="sw-project-menu" onKeyDown={(event) => {
      if (event.key === "Escape" && projectDetails) {
        event.stopPropagation();
        setProjectDetails(false);
        event.currentTarget.querySelector("button")?.focus();
      }
    }}>
      <button className="sw-project-button" type="button" aria-expanded={projectDetails} aria-controls="workspace-project-list" onClick={() => setProjectDetails(!projectDetails)}><Folder /><span>{projectFilterLabel(projectFilter, projectName)}</span><span className="sw-chevron" aria-hidden="true" /></button>
      {projectDetails && <div id="workspace-project-list" className="sw-project-details">
        <button type="button" className="sw-project-workspace" aria-pressed={projectFilter.mode === "workspace"}
          onClick={() => onProjectFilter(workspaceFilter)}><strong>Workspace</strong><span>Show every task</span></button>
        <fieldset>
          <legend>Show tasks in</legend>
          {filterProjects.map((entry) => <label key={entry.id}>
            <input type="checkbox" checked={isProjectChecked(projectFilter, entry.id)}
              onChange={(event) => onProjectFilter(toggleProject(projectFilter, entry.id, event.target.checked, projectIds))} />
            <span><strong>{entry.id}</strong><span>{entry.path}</span></span>
          </label>)}
        </fieldset>
      </div>}
    </div>
    <div className={`sw-provider sw-provider--${connected ? provider.state : "connecting"}`} role="status"><span aria-hidden="true" />{connected ? providerLabel(provider) : "Reconnecting"}</div>
    {providerDetail && <details className="sw-provider-detail">
      <summary title={providerDetail} aria-label={providerDetail}><LuTriangleAlert aria-hidden="true" /><span>{providerDetail}</span></summary>
      <div className="sw-usage-details" role="note">{providerDetail}</div>
    </details>}
    {storageUnavailable && <span className="sw-storage-issue" role="status" aria-label={storageMessage} title={storageMessage}>
      <LuTriangleAlert aria-hidden="true" /><span>Storage unavailable</span></span>}
    {snapshot.usage && <WorkspaceUsage usage={snapshot.usage} />}
  </header>
  );
}
