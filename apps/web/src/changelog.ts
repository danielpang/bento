/**
 * What has shipped, newest first, written by hand. `id` is the entry's
 * address (/changelog#<id>): never change a published one.
 */
export const CHANGELOG_URL = "https://usebento.ai/changelog";

export interface ChangelogEntry {
  id: string;
  /** ISO date. Rendered in the reader's locale, sorted as written. */
  date: string;
  title: string;
  /** A line under the heading, in prose. Skipped when the items say it. */
  summary?: string;
  items: { title: string; body: string }[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    id: "onboarding-walkthrough",
    date: "2026-10-06",
    title: "A walkthrough for your first board",
    items: [
      {
        title: "Four steps from an idea to a pull request",
        body: "The board now opens a short walkthrough: connect a repository, connect GitHub so agents can open pull requests and comment on code, set up your agents, and shape the pipeline. Each step opens the place that does the job and says when it is done.",
      },
      {
        title: "Browse for a repository",
        body: "On a Bento running on your own machine, Browse next to a repository path now opens your system's folder picker in the browser too, not only in the Mac app.",
      },
      {
        title: "Skip it, and bring it back",
        body: "Skip or finish and it stays away on every device, the Mac app included. Turn it back on from Settings, Account whenever you want to go through it again.",
      },
    ],
  },
  {
    id: "finish-early",
    date: "2026-08-17",
    title: "Move a card to Done from anywhere",
    items: [
      {
        title: "The Done lane takes drops",
        body: "Drag a card onto Done from any lane, including the backlog, and it is marked done with the remaining stages skipped rather than approved one at a time. A one-line copy fix does not need a design review, and a card somebody finished by hand wants recording rather than running.",
      },
      {
        title: "Mark done in the card's drawer",
        body: "The same move without a mouse, beside the stage actions. The card keeps the stage it was in, so Reopen puts it back there, and a card finished from the backlog reopens into the backlog.",
      },
    ],
  },
  {
    id: "board-navigation",
    date: "2026-08-07",
    title: "A board you can work from a phone",
    summary:
      "The console's chrome was built for a wide screen and said so on a narrow one. This release is about the parts around the board rather than the board itself.",
    items: [
      {
        title: "The topbar collapses into a menu",
        body: "Below 720px the project tools (agents, pipeline, repositories, contact, settings) move behind one button instead of wrapping into three rows of text above a board with no height left.",
      },
      {
        title: "A Done lane",
        body: "Finished and cancelled cards leave the stage they ended in and collect at the right of the board. A five-card review lane where four were already shipped used to read as a queue.",
      },
      {
        title: "Search the board",
        body: "One field over every lane, matching a card's title, its description, and any ticket id written in either. Punctuation is ignored, so ENG-441, eng 441, and eng441 all find the same card.",
      },
      {
        title: "Contact moved to the bottom bar",
        body: "Contact and this changelog now sit in a strip along the bottom of the console, reachable from any width without opening a menu first.",
      },
      {
        title: "The tab icon updates when it changes",
        body: "Icon links now carry a hash of the file behind them, so replacing an icon changes its address and browsers stop drawing the one they cached. The Mac app also picks up the bento mark, which it had never been given.",
      },
    ],
  },
];
