/**
 * Both boards share the project's one channel; the pipeline screen must
 * ignore swarm events or each triggers its full refresh.
 */
export function isSwarmEvent(event: unknown): boolean {
  const type = (event as { type?: unknown } | null)?.type;
  return typeof type === "string" && type.startsWith("swarm_");
}
