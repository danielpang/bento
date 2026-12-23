import type { sandboxes } from "@bento/db";

/** How long a landing in flight counts as activity on its machines. */
export const LANDING_ACTIVITY_MAX_MS = 30 * 60 * 1000;

/** The machine a row names is gone for good. The caller takes its gone path. */
export class SandboxGone extends Error {
  readonly sandboxId: string;
  readonly externalId: string;

  constructor(row: { id: string; externalId: string }, message?: string, cause?: unknown) {
    super(message ?? `sandbox ${row.externalId} no longer exists`, cause === undefined ? undefined : { cause });
    this.name = "SandboxGone";
    this.sandboxId = row.id;
    this.externalId = row.externalId;
  }
}

/** Refuses a row already marked destroyed, before a reader that is not a run uses it. */
export async function requireSandbox(row: Pick<typeof sandboxes.$inferSelect, "id" | "externalId" | "status">): Promise<void> {
  if (row.status === "destroyed") throw new SandboxGone(row);
}
