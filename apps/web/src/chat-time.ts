/** When a conversation's messages were said, in the person's own time zone. */

const DAY_MS = 86_400_000;

/** Days since the epoch on the local calendar: two moments of one local day share it. */
function localDay(at: number): number {
  const d = new Date(at);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/** "11:32 AM". */
export function timeOfDay(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** "Thursday, December 18, 2026 at 11:32 AM": the whole moment, for a tooltip. */
export function fullTime(at: number): string {
  const date = new Date(at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  return `${date} at ${timeOfDay(at)}`;
}

/**
 * A day divider: "Today at 11:32 AM", "Yesterday at 9:05 PM", the weekday
 * within the week, then the date, with the year once it is not this one.
 */
export function dayDivider(at: number, now: number): string {
  const time = timeOfDay(at);
  const ago = localDay(now) - localDay(at);
  if (ago === 0) return `Today at ${time}`;
  if (ago === 1) return `Yesterday at ${time}`;
  const d = new Date(at);
  if (ago > 1 && ago < 7) return `${d.toLocaleDateString([], { weekday: "long" })} at ${time}`;
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const date = d.toLocaleDateString([], sameYear ? { month: "long", day: "numeric" } : { month: "long", day: "numeric", year: "numeric" });
  return `${date} at ${time}`;
}

/**
 * The divider to draw before each message that opens a day, by the message's
 * key. A conversation that all happened on one day gets none.
 */
export function dayDividers(items: readonly { key: string; at?: number | undefined }[], now: number): Map<string, string> {
  const out = new Map<string, string>();
  let last: number | undefined;
  for (const item of items) {
    if (item.at === undefined) continue;
    const day = localDay(item.at);
    if (day === last) continue;
    last = day;
    out.set(item.key, dayDivider(item.at, now));
  }
  return out.size > 1 ? out : new Map();
}
