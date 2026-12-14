/** One field over every lane. Not a form: it filters as it is typed. */
export function BoardSearch({
  value,
  onChange,
  matches,
  onCommands,
}: {
  value: string;
  onChange: (next: string) => void;
  matches: number;
  onCommands?: () => void;
}) {
  const searching = value.trim().length > 0;
  return (
    <div className="search" data-on={searching || undefined}>
      <SearchMark />
      <input
        className="search-input"
        type="search"
        value={value}
        // The placeholder says a ticket id works.
        placeholder="Search cards or ticket id"
        aria-label="Search cards"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape clears rather than blurs.
          if (e.key === "Escape" && searching) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
          }
        }}
      />
      {!searching && onCommands && <button className="search-command" title="Commands (:, ?, or Ctrl+P). Use j and k to move between cards, n for a new card." aria-label="Find a card or action" onClick={onCommands}><kbd>?</kbd></button>}
      {searching && (
        <>
          {/* Polite, so the count waits for a pause in typing. */}
          <span className="visually-hidden" role="status" aria-live="polite">
            {matches === 1 ? "1 card matches" : `${matches} cards match`}
          </span>
          <button
            type="button"
            className="search-clear"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => onChange("")}
          >
            ×
          </button>
        </>
      )}
    </div>
  );
}

/** Drawn because U+1F50D renders as a colour emoji. */
export function SearchMark() {
  return (
    <svg
      className="search-mark"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="7" cy="7" r="4.4" />
      <path d="M10.3 10.3 14 14" strokeLinecap="round" />
    </svg>
  );
}
