// The models and reasoning efforts the provider offers, for the model picker and for checking a task's choice.
import type { ProviderServer } from "../engines/app-server.ts";
import { chooseModelSettings, knownEfforts, modelOptions, selectModelSettings, validateEffort, withDefaultEffort } from "../../shared/models.ts";
import type { ModelCatalog, ModelSettings, ProviderModel } from "../../shared/models.ts";
import { errorText } from "./session.ts";
import type { WorkspaceProvider } from "../../shared/types.ts";

const modelCatalogMs = 10 * 60_000;
const modelCatalogFailureMs = 10_000;
const knownEffort = (effort: string) => knownEfforts.includes(effort);
const demoModelCatalog: ModelCatalog = { models: [
  { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", isDefault: true },
  { id: "gpt-5.5-mini", label: "GPT-5.5 mini", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
] };

/** What the model catalog needs from the runtime. */
export type ModelCatalogHost = {
  readonly demo: boolean;
  readonly engine: WorkspaceProvider;
  readonly engineName: string;
  readonly providerId: string;
  /** The connected provider, or undefined while it is not ready. */
  server(): ProviderServer | undefined;
};

export class ModelCatalogSource {
  private readonly host: ModelCatalogHost;
  private catalog?: { catalog: ModelCatalog; expiresAt: number };
  private request?: Promise<ModelCatalog>;

  constructor(host: ModelCatalogHost) {
    this.host = host;
  }

  /** Forgets the list, for a provider that disconnected or changed. */
  clear() {
    delete this.catalog;
  }

  async choose(settings: ModelSettings, change: { model?: string | null; effort?: string | null }) {
    const needsCatalog = (typeof change.effort === "string" && !knownEffort(change.effort)) ||
      (this.host.engine !== "claude" && (change.model !== undefined || change.effort === null));
    const catalog = needsCatalog ? await this.list() : undefined;
    validateEffort(change.effort, catalog);
    const next = chooseModelSettings(settings, change);
    return this.host.engine === "claude" ? next : withDefaultEffort(next, catalog);
  }

  /**
   * Lists the models and reasoning efforts the provider offers, for the picker. Concurrent requests share one
   * provider call; a list is kept for ten minutes and a failure for ten seconds.
   */
  cached() {
    if (this.host.demo) return demoModelCatalog;
    return this.catalog && Date.now() < this.catalog.expiresAt ? this.catalog.catalog : undefined;
  }

  async list(): Promise<ModelCatalog> {
    if (this.host.demo) return demoModelCatalog;
    if (this.catalog && Date.now() < this.catalog.expiresAt) return this.catalog.catalog;
    const server = this.host.server();
    if (!server) return { models: [], error: `${this.host.engineName} is not connected.` };
    this.request ??= (async () => {
      let catalog: ModelCatalog;
      let keepMs = modelCatalogMs;
      // Codex 0.166 ignores modelProvider here and lists its own catalog; newer versions may scope the list.
      const customProvider = this.host.engine !== "claude" && this.host.providerId !== "openai";
      try {
        const models: ProviderModel[] = [];
        let cursor: string | null | undefined;
        for (let page = 0; page < 10; page += 1) {
          const response = await server.call<{ data?: ProviderModel[]; nextCursor?: string | null }>("model/list",
            { includeHidden: false, ...(customProvider ? { modelProvider: this.host.providerId } : {}), ...(cursor ? { cursor } : {}) });
          models.push(...(Array.isArray(response?.data) ? response.data : []));
          cursor = response?.nextCursor;
          if (!cursor) break;
        }
        // A custom provider serves its own configured model; Codex's catalog default describes OpenAI's.
        const options = modelOptions(models);
        if (customProvider) for (const option of options) delete option.isDefault;
        catalog = { models: options,
          ...(customProvider ? { note: `Codex may list models that ${this.host.providerId} does not offer.` } : {}) };
      } catch (error) {
        catalog = { models: [], error: `${this.host.engineName} did not list its models: ${errorText(error)}` };
        keepMs = modelCatalogFailureMs;
      }
      if (this.host.server() === server) this.catalog = { catalog, expiresAt: Date.now() + keepMs };
      return catalog;
    })().finally(() => { this.request = undefined; });
    return this.request;
  }

  /** The model settings a new task starts with, from CLAUDE_MODEL or CODEX_MODEL. */
  defaults(): ModelSettings {
    return selectModelSettings(this.host.engine === "claude" ? process.env.CLAUDE_MODEL : process.env.CODEX_MODEL);
  }
}
