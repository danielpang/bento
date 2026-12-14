import Docker from "dockerode";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * In probe order. dockerode only looks at /var/run/docker.sock, which
 * OrbStack, Colima and Rancher Desktop do not use.
 */
function candidateSockets(): string[] {
  const home = homedir();
  return [
    "/var/run/docker.sock",
    path.join(home, ".docker/run/docker.sock"),
    path.join(home, ".orbstack/run/docker.sock"),
    path.join(home, ".colima/default/docker.sock"),
    path.join(home, ".rd/docker.sock"),
  ];
}

export function resolveDockerSocket(): string | null {
  return candidateSockets().find((socket) => existsSync(socket)) ?? null;
}

/** Honours DOCKER_HOST, otherwise probes the known runtime sockets. */
export function createDockerClient(): Docker {
  if (process.env.DOCKER_HOST) return new Docker();
  const socketPath = resolveDockerSocket();
  return socketPath ? new Docker({ socketPath }) : new Docker();
}
