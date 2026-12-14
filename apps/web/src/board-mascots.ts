/** The most cards a board can hold and still show the mascots. */
export const MASCOT_MAX_CARDS = 3;

/** Where the mascots can be brought back from, said whenever they are put away. */
export const MASCOTS_REENABLE_NOTE = "You can bring the mascots back any time from Settings, Account.";

export function showBoardMascots({
  cards,
  drawerOpen,
  narrowed,
}: {
  cards: number;
  drawerOpen: boolean;
  /** A search query or a focus filter is applied. */
  narrowed: boolean;
}): boolean {
  return cards <= MASCOT_MAX_CARDS && !drawerOpen && !narrowed;
}
