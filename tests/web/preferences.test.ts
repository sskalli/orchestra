import assert from "node:assert/strict";
import { test } from "node:test";
import { workspacePreferences } from "../../src/web/state/preferences.ts";

test("browser drafts stay with their mode and Codex model provider", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const state = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => state.get(key) ?? null,
      setItem: (key: string, value: string) => state.set(key, value),
    },
  });
  try {
    const project = "/example/project";
    state.set("orchestra:workspace:v1:codex:/example/project:view", JSON.stringify({
      drafts: { task: "Default draft" },
    }));

    const company = workspacePreferences(project, "codex", "company-gateway");
    assert.deepEqual(company.readView().drafts, {});
    company.writeView({ selectedId: null, drafts: { task: "Company draft" } });

    const defaultProvider = workspacePreferences(project, "codex", "openai");
    assert.deepEqual(defaultProvider.readView().drafts, { task: "Default draft" });
    defaultProvider.writeView({ ...defaultProvider.readView(), drafts: { task: "Updated default draft" } });
    assert.deepEqual(workspacePreferences(project, "codex").readView().drafts, { task: "Updated default draft" });
    assert.deepEqual(workspacePreferences(project, "codex", "company-gateway").readView().drafts, { task: "Company draft" });
    assert.deepEqual(workspacePreferences(project, "codex", "another-gateway").readView().drafts, {});
    assert.deepEqual(workspacePreferences(project, "demo").readView().drafts, {});
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
