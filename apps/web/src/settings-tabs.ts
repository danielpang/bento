/**
 * Which settings sections exist in this mode, and which a link lands on.
 * Billing joins late (after /api/billing/plan answers): keep it while the
 * address asks for it, until the endpoint says there is no billing.
 */

export type SettingsTab =
  | "appearance"
  | "shortcuts"
  | "projects"
  | "config"
  | "providers"
  | "github"
  | "linear"
  | "slack"
  | "mcp"
  | "team"
  | "billing"
  | "account";

/** Slack installs an app for an organization, which local mode does not have. */
const MULTI_ONLY: SettingsTab[] = ["slack"];

const ALWAYS: { id: SettingsTab; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "shortcuts", label: "Keyboard shortcuts" },
  { id: "projects", label: "Projects" },
  { id: "config", label: "Config" },
  { id: "providers", label: "Providers" },
  { id: "github", label: "GitHub" },
  { id: "linear", label: "Linear" },
  { id: "slack", label: "Slack" },
  { id: "mcp", label: "MCP" },
];

export const KNOWN_SETTINGS_TABS: SettingsTab[] = [
  ...ALWAYS.map((t) => t.id),
  "team",
  "billing",
  "account",
];

export function settingsSections(
  mode: "local" | "multi",
  opts: { hasBilling: boolean; requested: SettingsTab },
): { id: SettingsTab; label: string }[] {
  // Filtered, not appended, so a team-only section keeps its place in the
  // strip.
  const base = ALWAYS.filter((entry) => mode === "multi" || !MULTI_ONLY.includes(entry.id));
  // Account holds the onboarding walkthrough switch, which local mode
  // has too; the sign in and deletion controls on it are multi only.
  if (mode === "local") return [...base, { id: "account", label: "Account" }];
  return [
    ...base,
    { id: "team", label: "Team" },
    ...(opts.hasBilling || opts.requested === "billing"
      ? [{ id: "billing" as const, label: "Billing" }]
      : []),
    { id: "account", label: "Account" },
  ];
}

export function resolveSettingsTab(
  sections: { id: SettingsTab }[],
  requested: SettingsTab,
): SettingsTab {
  return sections.some((t) => t.id === requested) ? requested : "appearance";
}
