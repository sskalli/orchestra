const roles = {
  lead: "Lead",
  coder: "Coder",
  reviewer: "Reviewer",
  tester: "Tester",
  designer: "Designer",
  analyser: "Researcher",
  pm: "Product adviser",
} as const;

export function agentAppearance({ name, duty }: { name: string; duty?: string }) {
  const roleLabel = duty && Object.hasOwn(roles, duty) ? roles[duty as keyof typeof roles] : undefined;
  return { displayName: name, roleLabel };
}
