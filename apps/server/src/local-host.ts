/**
 * Which names a local-mode server answers to.
 *
 * Local mode has no sign in: whoever reaches the API is the local user.
 * Listening on 127.0.0.1 keeps other machines out, but not a web page
 * the user has open in a browser on this machine. Such a page can point
 * its own domain name at 127.0.0.1 (DNS rebinding), after which the
 * browser treats the local server as the page's own origin and lets it
 * read every answer: projects, transcripts, artifacts, and a
 * repository's setup command, which the next run executes. What gives
 * that page away is the Host it sends, which is its own domain name and
 * never a loopback name. So the actor middleware refuses any other Host
 * before it grants the local identity.
 *
 * The routes a sandbox calls back on (the model proxy and the MCP
 * gateway, reached as host.docker.internal) are mounted outside that
 * middleware and authenticate by run token, so they are unaffected.
 */

const IPV4_LOOPBACK = /^127(\.\d{1,3}){3}$/;

/**
 * One label of a host name, or one octet of an IPv4 address. Wildcards,
 * ports, schemes and IPv6 addresses are refused, so a typo cannot widen
 * the list into something nobody meant.
 */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Whether a host name (no port) is this machine's loopback. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || IPV4_LOOPBACK.test(host);
}

/**
 * The host name a request was addressed to, without its port.
 *
 * The Host header when there is one, because that is what the browser
 * sent: an absolute request line (`GET http://localhost/... HTTP/1.1`)
 * makes the request's URL ignore the header, and a rebound page's Host
 * would then go unread. The URL stands in only when there is no header
 * at all, which is how an in-process `app.request()` arrives. Null when
 * the header does not parse, which is refused like any foreign name.
 */
export function requestHostname(request: Request): string | null {
  const header = request.headers.get("host");
  try {
    return new URL(header ? `http://${header}` : request.url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Whether a request was addressed to this machine by a loopback name. */
export function isLoopbackRequest(request: Request): boolean {
  const hostname = requestHostname(request);
  return hostname !== null && isLoopbackHostname(hostname);
}

/**
 * Whether a local-mode server may answer this request as the local
 * user: a loopback name, or one the person listed in
 * BENTO_LOCAL_ALLOWED_HOSTS because they reach this server by it on
 * purpose.
 */
export function localRequestAllowed(request: Request, allowedHosts: readonly string[]): boolean {
  const hostname = requestHostname(request);
  if (hostname === null) return false;
  return isLoopbackHostname(hostname) || allowedHosts.includes(hostname);
}

/**
 * BENTO_LOCAL_ALLOWED_HOSTS, comma separated. Each entry is a bare host
 * name or IPv4 address, compared without case and without the port.
 * Throws on anything else, because a setting that silently does not
 * take effect is how a server ends up misconfigured without anyone
 * noticing.
 */
export function parseLocalAllowedHosts(value: string | undefined): string[] {
  if (!value) return [];
  const entries = value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const invalid = entries.filter((entry) => !HOST_NAME.test(entry));
  if (invalid.length > 0) {
    throw new Error(
      `BENTO_LOCAL_ALLOWED_HOSTS takes host names separated by commas, with no scheme, port, path or wildcard. Not a host name: ${invalid.join(", ")}`,
    );
  }
  return [...new Set(entries)];
}

/** What a refused request is told. */
export const LOCAL_HOST_REFUSED =
  "This local Bento server answers only requests addressed to localhost or 127.0.0.1. To reach it by another name, add that name to BENTO_LOCAL_ALLOWED_HOSTS and restart Bento.";

const warned = new Set<string>();
const MAX_WARNED = 20;

/**
 * Says once per name, in the server log, that a request was refused, so
 * a person whose console went blank can find out why. Capped, because
 * the names come from whoever is sending the requests.
 */
export function warnRefusedHost(request: Request): void {
  const hostname = requestHostname(request) ?? "(unreadable Host header)";
  if (warned.has(hostname) || warned.size >= MAX_WARNED) return;
  warned.add(hostname);
  console.warn(
    `refused a request addressed to ${JSON.stringify(hostname)}: local mode answers only loopback names. Add the name to BENTO_LOCAL_ALLOWED_HOSTS if you reach Bento by it on purpose.`,
  );
}
