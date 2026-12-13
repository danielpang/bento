import { useEffect, useState } from "react";

/**
 * The examples an empty composer shows as its placeholder, a different
 * one every two seconds, so the box shows the range of what can be asked
 * rather than one sentence read once and then ignored. The Mac app cycles
 * through the same lists (`apps/mac/crates/bento-app/src/suggestions.rs`).
 */

/** How long each example stays. */
export const SUGGESTION_PERIOD_MS = 2000;

/** Questions for a session: the code read and explained, nothing changed. */
export const SESSION_SUGGESTIONS = [
  "Where does the login flow live, and why does it redirect twice?",
  "Why is the first load of the checkout page slow?",
  "Which tests cover the billing webhooks, and what do they miss?",
  "How does a request get from the router to the database?",
  "Where do we read the API key, and does any of them log it?",
  "What changed this week that could break sign up?",
] as const;

/** Work for a new card: what to build, and where its edges are. */
export const CARD_SUGGESTIONS = [
  "Add a rate limit to the public API. Which endpoints, the limits, and what to leave alone.",
  "Fix the double redirect after login, and add a test that would have caught it.",
  "Paginate the projects list at 50 rows, keeping the current sort and filters.",
  "Add dark mode to the settings page, using the existing color tokens.",
  "Replace the hand written date formatting with Intl, keeping the output the same.",
  "Show new teams a setup checklist until every step is done.",
] as const;

/**
 * The example to show now. Ticks only while `active` (the box is empty),
 * so a typed message stops the timer instead of re-rendering under the
 * person's typing.
 */
export function useRotatingSuggestion(list: readonly string[], active: boolean): string {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (!active || list.length < 2) return;
    const timer = setInterval(() => setStep((n) => n + 1), SUGGESTION_PERIOD_MS);
    return () => clearInterval(timer);
  }, [active, list]);
  return list[step % list.length] ?? "";
}
