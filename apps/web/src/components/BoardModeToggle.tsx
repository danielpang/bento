import type { BoardMode } from "../swarm/view-state.js";

export function BoardModeToggle({
  mode,
  locked,
  onSelect,
  hrefFor,
}: {
  /** Null off the board (on Analytics), where neither board is open. */
  mode: BoardMode | null;
  /** The team's plan does not include swarms. */
  locked: boolean;
  onSelect?: (mode: BoardMode) => void;
  hrefFor?: (mode: BoardMode) => string;
}) {
  return (
    <div className="seg" role="group" aria-label="Board">
      <Segment id="pipeline" label="Pipeline" mode={mode} onSelect={onSelect} hrefFor={hrefFor} />
      <Segment id="swarms" label="Swarms" mode={mode} locked={locked} onSelect={onSelect} hrefFor={hrefFor} />
    </div>
  );
}

function Segment({
  id,
  label,
  mode,
  locked,
  onSelect,
  hrefFor,
}: {
  id: BoardMode;
  label: string;
  mode: BoardMode | null;
  locked?: boolean;
  onSelect?: (mode: BoardMode) => void;
  hrefFor?: (mode: BoardMode) => string;
}) {
  const current = mode === id;
  const href = hrefFor?.(id);
  /*
   * An anchor when there is an address, so the choice can be copied or opened
   * in a tab. The click is still handled here to avoid a full page load.
   */
  if (href) {
    return (
      <a
        className="seg-item"
        href={href}
        aria-current={current ? "page" : undefined}
        data-on={current ? "" : undefined}
        data-locked={locked ? "" : undefined}
        onClick={(e) => {
          if (!onSelect || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          onSelect(id);
        }}
      >
        {label}
        {locked && <Lock />}
      </a>
    );
  }
  return (
    <button
      className="seg-item"
      type="button"
      aria-current={current ? "page" : undefined}
      data-on={current ? "" : undefined}
      data-locked={locked ? "" : undefined}
      onClick={() => onSelect?.(id)}
    >
      {label}
      {locked && <Lock />}
    </button>
  );
}

function Lock() {
  return (
    <span className="seg-lock" aria-hidden="true" title="Not on this plan">
      <LockMark />
    </span>
  );
}

function LockMark() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3.25" y="7" width="9.5" height="7" rx="1.6" />
      <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  );
}
