import type { SwarmArtifact, SwarmTask } from "./types.js";

/** How the swarm page names an artifact: type, source, and path split. Pure. */

/** What an artifact is, in the word the table's Type column prints. */
export function artifactTypeLabel(kind: SwarmArtifact["kind"]): string {
  switch (kind) {
    case "markdown":
      return "Markdown";
    case "mermaid":
      return "Diagram";
    case "image":
      return "Image";
    case "html":
      return "HTML";
    default:
      return "File";
  }
}

/** An artifact's source: its task if the swarm still has it, else the stage. */
export function artifactSourceLabel(
  artifact: Pick<SwarmArtifact, "swarmTaskId" | "stageName">,
  tasks: Pick<SwarmTask, "id" | "title">[],
): string {
  const task = artifact.swarmTaskId ? tasks.find((row) => row.id === artifact.swarmTaskId) : undefined;
  return task?.title || artifact.stageName;
}

/** A path as the file's name and the folder it sits in, the folder ending in a slash. */
export function splitArtifactPath(path: string): { name: string; dir: string } {
  const trimmed = path.replace(/\/+$/, "");
  const at = trimmed.lastIndexOf("/");
  if (at < 0) return { name: trimmed || path, dir: "" };
  return { name: trimmed.slice(at + 1), dir: trimmed.slice(0, at + 1) };
}

/** A failed refetch keeps the old list; identical rows keep the same array. */
export function artifactsAfterRefetch(previous: SwarmArtifact[], next: SwarmArtifact[] | null): SwarmArtifact[] {
  if (next === null) return previous;
  if (
    next.length === previous.length &&
    next.every((row, at) => {
      const was = previous[at]!;
      return row.id === was.id && row.size === was.size && row.createdAt === was.createdAt && row.path === was.path && row.kind === was.kind;
    })
  ) {
    return previous;
  }
  return next;
}
