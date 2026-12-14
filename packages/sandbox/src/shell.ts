/**
 * Shell quoting for the scripts the drivers write. One copy, so the ref rule
 * cannot drift between them.
 */

/** Minimal POSIX single-quote escaping for interpolated paths and URLs. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A git ref that needs no quoting; anything else is refused, because a ref is
 * interpolated bare into refspecs and the shell. No leading dash, so it
 * cannot be read as a flag.
 */
export function shellQuotePart(value: string): string {
  if (!/^[a-zA-Z0-9._/-]+$/.test(value) || value.startsWith("-")) throw new Error("unsafe git reference");
  return value;
}
