const roles = {
  lead: "Lead",
  coder: "Coder",
  reviewer: "Reviewer",
  tester: "Tester",
  designer: "Designer",
  analyser: "Researcher",
  pm: "Product adviser",
} as const;

/** Main chats use this green until the user picks another color. */
export const taskColor = "#6fff9d";
/** Subagents get one of these at random when they are created. Green stays reserved for main chats. */
export const agentPalette = ["#f5d347", "#ff6269", "#ad7bff", "#ffb86a", "#ff69d1", "#42e8ff", "#5799ff", "#a4b7d0", "#c6f36b", "#ff8f6b"] as const;
export const agentColorPattern = /^#[0-9a-f]{6}$/i;

export function randomAgentColor(random = Math.random) {
  return agentPalette[Math.floor(random() * agentPalette.length) % agentPalette.length];
}

/** Subagents saved before colors were stored keep a stable color derived from their ID. */
function fallbackColor(id: string) {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return agentPalette[hash % agentPalette.length];
}

export function agentAppearance({ id, name, duty, color }: { id?: string; name: string; duty?: string; color?: string }, taskRoot = false) {
  const roleLabel = duty && Object.hasOwn(roles, duty) ? roles[duty as keyof typeof roles] : undefined;
  const chosen = color && agentColorPattern.test(color) ? color : undefined;
  return { displayName: name, color: chosen ?? (taskRoot || !id ? taskColor : fallbackColor(id)), roleLabel };
}
