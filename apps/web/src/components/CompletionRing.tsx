import { clampFraction, formatCompletion, ringGeometry } from "../swarm/layout.js";

/**
 * The completion fraction rolled up from the leaves, drawn on the swarm's
 * tab, the header, every plan node and every leaf. The arc is geometry from
 * `layout.ts`, so every ring rounds the same way.
 */
export function CompletionRing({
  fraction,
  size = 16,
  stroke = 2.5,
  tone = "brand",
  showLabel = false,
  title,
}: {
  fraction: number;
  size?: number;
  stroke?: number;
  /** The arc can show status while its length shows completion. */
  tone?: "brand" | "muted" | "running" | "succeeded" | "failed" | "gated" | "idle";
  /** Prints the percentage in the middle. Only the header is big enough. */
  showLabel?: boolean;
  title?: string;
}) {
  const ring = ringGeometry(fraction, size, stroke);
  const label = formatCompletion(fraction);
  const full = clampFraction(fraction) >= 1;
  const displayTone = full && (tone === "brand" || tone === "muted") ? "succeeded" : tone;
  return (
    <span
      className="ring"
      data-tone={displayTone}
      data-full={full ? "" : undefined}
      style={{ width: `${size}px`, height: `${size}px` }}
      role="img"
      aria-label={`${label} done`}
      title={title ?? `${label} done`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false">
        <circle
          className="ring-track"
          cx={ring.centre}
          cy={ring.centre}
          r={ring.radius}
          fill="none"
          strokeWidth={stroke}
        />
        <circle
          className="ring-arc"
          cx={ring.centre}
          cy={ring.centre}
          r={ring.radius}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${ring.dash} ${ring.gap}`}
          // Starts at the top rather than at three o'clock.
          transform={`rotate(-90 ${ring.centre} ${ring.centre})`}
        />
      </svg>
      {showLabel && <span className="ring-label">{label}</span>}
    </span>
  );
}

/** The outline's bar: the same fraction, from the same model, as a length. */
export function CompletionBar({ fraction, title }: { fraction: number; title?: string }) {
  const value = clampFraction(fraction);
  return (
    <span
      className="swarm-bar"
      role="img"
      aria-label={`${formatCompletion(fraction)} done`}
      title={title ?? `${formatCompletion(fraction)} done`}
      data-full={value >= 1 ? "" : undefined}
    >
      <span className="swarm-bar-fill" style={{ width: `${value * 100}%` }} />
    </span>
  );
}
