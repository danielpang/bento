/**
 * The drawer's Description rules. The text comes from the create dialog,
 * Linear, or Slack, so blank and very long are ordinary inputs.
 */

/** Whitespace only counts as empty, and gets no section. */
export function hasDescription(text: string | null | undefined): boolean {
  return typeof text === "string" && text.trim().length > 0;
}

/** Trimmed only: inner line breaks are the author's paragraphs. */
export function descriptionText(text: string | null | undefined): string {
  return (text ?? "").trim();
}

/** What opens unclamped. Tracks the CSS clamp on `.card-description`. */
const CLAMP_LINES = 12;
const CLAMP_CHARS = 900;

export function needsClamp(text: string | null | undefined): boolean {
  const body = descriptionText(text);
  if (body.length === 0) return false;
  return body.length > CLAMP_CHARS || body.split("\n").length > CLAMP_LINES;
}
