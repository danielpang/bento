import { shellQuote, shellQuotePart } from "./shell.js";

/**
 * Fetches the swarm's branch from a worker's start bundle. `exportRepository`
 * builds it with `git bundle create HEAD ^base`, whose only ref is HEAD. A
 * range bundle carries `refs/heads/<branch>` and no HEAD. The named ref wins,
 * else HEAD. Forced, so a second provision replaces a stale head.
 */
export function fetchStartBundleCommand(dir: string, bundlePath: string, branch: string): string {
  const quotedDir = shellQuote(dir);
  const quotedPath = shellQuote(bundlePath);
  const ref = shellQuotePart(branch);
  const wanted = `refs/heads/${ref}`;
  /**
   * One command per line, for a script under `set -e`. As an `&&`/`||` chain,
   * a failed `list-heads` (a truncated bundle) ended as "has no ref" in place
   * of git's own error.
   */
  return [
    `cd ${quotedDir}`,
    `start_heads=$(git bundle list-heads ${quotedPath})`,
    `start_ref=$(printf '%s\\n' "$start_heads" | awk -v wanted="${wanted}" '$2 == wanted { print $2; exit }')`,
    `if [ -z "$start_ref" ]; then start_ref=$(printf '%s\\n' "$start_heads" | awk '$2 == "HEAD" { print $2; exit }'); fi`,
    `if [ -z "$start_ref" ]; then printf '%s\\n' "the starting branch bundle has no ref for ${ref}" >&2; exit 1; fi`,
    `git fetch ${quotedPath} "+$start_ref:refs/heads/${ref}"`,
  ].join("\n");
}
