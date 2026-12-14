import type { features } from "@bento/db";

type Feature = Pick<typeof features.$inferSelect, "standalone" | "currentStageId">;

/**
 * Whether a card's runs are a plain conversation, not stage work. Once a
 * session is moved into a stage it is an ordinary card, so the flag alone
 * does not decide.
 */
export function isSessionCard(feature: Feature): boolean {
  return feature.standalone && feature.currentStageId === null;
}

export { SESSION_TITLE_MAX, sessionTitle } from "@bento/core";
