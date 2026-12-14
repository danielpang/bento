/** Where the walkthrough can be brought back from, said whenever it is put away. */
export const ONBOARDING_REENABLE_NOTE =
  "You can bring this walkthrough back any time from Settings, Account.";

export const MISSING_REPOSITORY = "a repository to work in";
export const MISSING_CREDENTIALS = "a model provider key or a connected subscription to run on";

/**
 * What a card needs and is known to be missing: a place to work and a
 * provider key or subscription. Null (still reading) never counts. Same rule
 * as the Mac app (`screens/onboarding.rs`).
 */
export function onboardingMissing(facts: {
  hasProjects: boolean;
  repoCount: number | null;
  hasKey: boolean | null;
  subscriptions: number | null;
}): string[] {
  const missing: string[] = [];
  if (!facts.hasProjects || facts.repoCount === 0) missing.push(MISSING_REPOSITORY);
  if (facts.hasKey === false && facts.subscriptions === 0) missing.push(MISSING_CREDENTIALS);
  return missing;
}

/** The warning's sentence for what is missing, or null when nothing is. */
export function onboardingWarning(missing: readonly string[]): string | null {
  if (missing.length === 0) return null;
  return `Agents need ${missing.join(" and ")}. Until then every card's run fails. You can set them up later: a project from the board, and keys or subscriptions under Agents.`;
}
