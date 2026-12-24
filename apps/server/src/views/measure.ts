import { checkView } from "./check.js";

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

/** The `view` blocks of a message, as the app finds them: a closed fence whose first word is view. */
export function viewBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fence = /^[ \t>]*(`{3,}|~{3,})[ \t]*view\b[^\n]*\n([\s\S]*?)\n[ \t>]*\1[ \t]*$/gm;
  for (const match of text.matchAll(fence)) blocks.push(match[2]!);
  return blocks;
}

export function emptyTally(): ViewTally {
  return { answers: 0, withViews: 0, views: 0, asWritten: 0, putRight: 0, refused: 0 };
}

export function tallyAnswer(tally: ViewTally, text: string): void {
  const blocks = viewBlocks(text);
  if (text.split(/\s+/).length >= LONG_ANSWER_WORDS || blocks.length > 0) tally.answers += 1;
  if (blocks.length > 0) tally.withViews += 1;
  for (const block of blocks) {
    tally.views += 1;
    const said = checkView(block);
    if (said === "This view draws as written.") tally.asWritten += 1;
    else if (said.startsWith("This view will not draw")) tally.refused += 1;
    else tally.putRight += 1;
  }
}

/** The share of views that draw as written, or null when there are none to judge. */
export function asWrittenShare(tally: ViewTally): number | null {
  return tally.views === 0 ? null : tally.asWritten / tally.views;
}
