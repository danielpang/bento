import { tallyViews } from "./check.js";

/** How one agent's views turned out. */
export interface ViewTally {
  /** Agent answers long enough that a view was a fair choice. */
  answers: number;
  /** Of those, how many held a view. */
  withViews: number;
  views: number;
  /** Views the app draws exactly as written. */
  asWritten: number;
  /** Views that draw after something was put right or left out. */
  putRight: number;
  /** Views shown as a code block. */
  refused: number;
}

/** A shorter answer is fine as plain text, so it does not count toward how often views are used. */
const LONG_ANSWER_WORDS = 150;

export function emptyTally(): ViewTally {
  return { answers: 0, withViews: 0, views: 0, asWritten: 0, putRight: 0, refused: 0 };
}

export function tallyAnswer(tally: ViewTally, text: string): void {
  const { asWritten, putRight, refused } = tallyViews(text);
  const views = asWritten + putRight + refused;
  if (text.split(/\s+/).length >= LONG_ANSWER_WORDS || views > 0) tally.answers += 1;
  if (views > 0) tally.withViews += 1;
  tally.views += views;
  tally.asWritten += asWritten;
  tally.putRight += putRight;
  tally.refused += refused;
}

/** The share of views that draw as written, or null when there are none to judge. */
export function asWrittenShare(tally: ViewTally): number | null {
  return tally.views === 0 ? null : tally.asWritten / tally.views;
}
