/**
 * The console's keyboard shortcuts, as Settings lists them. The board's
 * handler in App.tsx answers these keys; a key added there belongs
 * here too, or nobody will find it.
 */

export interface Shortcut {
  /** Alternatives, each a list of keys pressed together. "Mod" is ⌘ on a Mac and Ctrl elsewhere. */
  keys: string[][];
  action: string;
  /** Only shown to beta testers, because the key only works for them. */
  beta?: boolean;
}

export interface ShortcutGroup {
  title: string;
  shortcuts: Shortcut[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "Board",
    shortcuts: [
      { keys: [["N"]], action: "New card" },
      { keys: [["/"]], action: "Search the board" },
      { keys: [["Esc"]], action: "Clear the search, or close the open card" },
      { keys: [["?"], [":"], ["Ctrl", "P"]], action: "Find a card or action", beta: true },
      { keys: [["J"], ["K"]], action: "Next or previous card in the group view", beta: true },
    ],
  },
  {
    title: "Sessions",
    shortcuts: [{ keys: [["N"]], action: "New session", beta: true }],
  },
  {
    title: "Writing",
    shortcuts: [
      { keys: [["Mod", "Enter"]], action: "Add the card, or send the prompt" },
      { keys: [["Enter"]], action: "Send a message to the card's agent" },
      { keys: [["Shift", "Enter"]], action: "New line in a message" },
    ],
  },
  {
    title: "Anywhere",
    shortcuts: [
      { keys: [["Esc"]], action: "Close a dialog or drawer" },
      { keys: [["←"], ["→"]], action: "Previous or next artifact in a swarm's drawer" },
    ],
  },
];

/** The groups a person sees: beta keys only for beta testers, and no empty group. */
export function visibleShortcutGroups(beta: boolean): ShortcutGroup[] {
  return SHORTCUT_GROUPS.map((group) => ({ ...group, shortcuts: group.shortcuts.filter((s) => beta || !s.beta) }))
    .filter((group) => group.shortcuts.length > 0);
}

/** How a key reads on this machine: Mod, Shift and Enter as Mac glyphs on a Mac. */
export function keyLabel(key: string, mac: boolean): string {
  if (!mac) return key === "Mod" ? "Ctrl" : key;
  return ({ Mod: "⌘", Shift: "⇧", Enter: "↩", Ctrl: "⌃" } as Record<string, string>)[key] ?? key;
}

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/**
 * Whether a key landed in something that takes typing, where a bare
 * letter is a letter and never a shortcut.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null;
}
