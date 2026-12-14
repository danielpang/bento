/**
 * Hosts a team adds to its locked agents' network: a host name or
 * `*.example.com`, as Modal's allowlist takes. Never a wildcard over a suffix
 * like `*.com`. Only the server refuses multi part public suffixes
 * (`*.co.uk`): the suffix list is too big for the console.
 */

export interface AllowedHostOptions {
  /** True when `name` is a public suffix anyone can register under. */
  isPublicSuffix?: (name: string) => boolean;
}

/** More than this is no longer a lock anybody can read. */
export const MAX_ALLOWED_HOSTS = 100;

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** One entry, normalized, or the reason it was refused. A URL is cut to its host. */
export function parseAllowedHost(
  raw: string,
  options: AllowedHostOptions = {},
): { host: string } | { error: string } {
  let value = raw.trim().toLowerCase();
  if (!value) return { error: "An entry is empty." };
  const scheme = value.match(/^[a-z][a-z0-9+.-]*:\/\//);
  if (scheme) value = value.slice(scheme[0].length);
  value = value.replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");

  const wildcard = value.startsWith("*.");
  const name = wildcard ? value.slice(2) : value;
  if (name.includes("*")) {
    return { error: `${raw.trim()}: a wildcard can only lead, as in *.example.com.` };
  }
  const labels = name.split(".");
  if (!name || labels.some((label) => !LABEL.test(label))) {
    return { error: `${raw.trim()} is not a host name.` };
  }
  if (wildcard && (labels.length < 2 || options.isPublicSuffix?.(name))) {
    return { error: `${raw.trim()} is too broad. Use a domain, as in *.example.com.` };
  }
  return { host: wildcard ? `*.${name}` : name };
}

/** A list, deduplicated in order, or every refusal. Blank lines are skipped. */
export function parseAllowedHosts(
  entries: readonly string[],
  options: AllowedHostOptions = {},
): { hosts: string[] } | { errors: string[] } {
  const hosts: string[] = [];
  const errors: string[] = [];
  for (const entry of entries) {
    if (!entry.trim()) continue;
    const parsed = parseAllowedHost(entry, options);
    if ("error" in parsed) errors.push(parsed.error);
    else if (!hosts.includes(parsed.host)) hosts.push(parsed.host);
  }
  if (hosts.length > MAX_ALLOWED_HOSTS) {
    errors.push(`At most ${MAX_ALLOWED_HOSTS} sites.`);
  }
  return errors.length > 0 ? { errors } : { hosts };
}
