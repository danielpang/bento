import { CHANGELOG_URL } from "../changelog.js";

/**
 * The strip along the bottom of the console, for what is about Bento rather
 * than the board. Presentational: the caller owns the contact dialog, because
 * the hamburger menu opens the same one.
 */
export function BottomBar({ onContact }: { onContact: () => void }) {
  return (
    <nav className="bottombar" aria-label="About Bento">
      <button type="button" className="bottombar-tab" onClick={onContact}>
        Contact
      </button>
      <a className="bottombar-tab" href={CHANGELOG_URL} target="_blank" rel="noreferrer">
        Changelog
      </a>
    </nav>
  );
}
