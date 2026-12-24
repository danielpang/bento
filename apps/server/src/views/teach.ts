import path from "node:path";
import { writeSandboxFiles, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import { VIEWS_REFERENCE } from "./reference-text.js";

/** Beside the checkouts, never inside one, so an agent cannot commit it. */
const REFERENCE_DIR = ".bento-views";
const REFERENCE_FILE = "views.md";
/** Where an agent writes a view to check it: outside the checkouts, like the reference. */
const DRAFT_FILE = "draft.md";

/** What a run's prompt needs to teach views. */
export interface ViewsForRun {
  /** Where the reference is in the run's workspace. */
  reference: string;
  /** Where to write a view and the shell command that checks it, when the run can reach the server. */
  check: { file: string; command: string } | null;
}

/** The desktop app draws a `mermaid` fence in a message as the diagram. */
export const REPLY_DIAGRAM_LINE =
  "When a flow, a structure or a sequence is easier to see than to read, put it in your reply as a ```mermaid code block. It is shown as a diagram. Keep short answers as plain text.";

/** Every run pays for this paragraph, so the catalog itself is in the file it points to. */
export function replyShapeLine(views: ViewsForRun | null): string {
  if (!views) return REPLY_DIAGRAM_LINE;
  const lines = [
    `When an answer has a shape that prose hides (a flow, a structure, a comparison, numbers, a walk through several files), draw it as a view: a fenced \`\`\`view block in your reply, which is shown as cards, tabs, tables, charts and diagrams. Read ${views.reference} before your first one, and use only the tags it lists. Keep short and conversational answers as plain text. A \`\`\`mermaid block is also shown as a diagram.`,
  ];
  if (views.check) {
    lines.push(`To check a view before you send it, write it to ${views.check.file} and run this, which prints what would not draw as you wrote it:\n${views.check.command}`);
  }
  return lines.join("\n");
}

/**
 * Writes the reference into the run's workspace and answers where it is, or
 * null when it could not be written: a run that cannot read the catalog is
 * not asked to write from it.
 */
async function placeViewsReference(driver: SandboxDriver, handle: SandboxHandle): Promise<string | null> {
  const directory = path.posix.join(handle.workdir, REFERENCE_DIR);
  try {
    await writeSandboxFiles(driver, handle, directory, [{ name: REFERENCE_FILE, data: Buffer.from(VIEWS_REFERENCE, "utf8").toString("base64") }], { overwrite: true });
    return path.posix.join(directory, REFERENCE_FILE);
  } catch (err) {
    console.warn("could not write the views reference into a workspace:", err);
    return null;
  }
}

/** What this run is taught, or null when the reference could not be written. `check` builds the command for a file. */
export async function viewsForRun(driver: SandboxDriver, handle: SandboxHandle, check: ((file: string) => string) | null): Promise<ViewsForRun | null> {
  const reference = await placeViewsReference(driver, handle);
  if (!reference) return null;
  const file = path.posix.join(handle.workdir, REFERENCE_DIR, DRAFT_FILE);
  return { reference, check: check ? { file, command: check(file) } : null };
}
