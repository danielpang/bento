import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "./context.js";
import { driverForSandbox, SandboxDriverUnavailable } from "./orchestrator/sandbox-driver.js";
import { writeSandboxFiles } from "./sandbox-files.js";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const messageAttachments = z
  .array(
    z.object({
      name: z.string().min(1).max(180),
      mime: z.string().max(100),
      data: z
        .string()
        .max(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/)
        .refine(
          (data) => data.length % 4 === 0 && Buffer.byteLength(data, "base64") <= MAX_ATTACHMENT_BYTES,
          "Invalid attachment data",
        ),
    }),
  )
  .max(3)
  .refine(
    (items) =>
      items.reduce((size, item) => size + Buffer.byteLength(item.data, "base64"), 0) <= 8 * 1024 * 1024,
    "Attachments must total at most 8 MB",
  );
export type MessageAttachment = z.infer<typeof messageAttachments>[number];

/**
 * User-selected bytes enter only the already-authorized card's sandbox, never
 * a shell argument.
 */
export async function writeMessageAttachments(
  driver: SandboxDriver,
  handle: SandboxHandle,
  attachments: MessageAttachment[],
): Promise<string[]> {
  if (!driver.supportsStdin) throw new Error("This sandbox cannot receive file attachments.");
  const directory = path.posix.join(handle.workdir, `.bento-input-${randomUUID()}`);
  const files = attachments.map((item, index) => ({
    data: item.data,
    name: `${index + 1}-${path.basename(item.name).replace(/[^\p{L}\p{N}._-]/gu, "_") || "attachment"}`,
  }));
  try {
    return await writeSandboxFiles(driver, handle, directory, files, { overwrite: false });
  } catch {
    throw new Error("Could not transfer attachments to the agent workspace. Try again.");
  }
}

/** The line an agent reads under a message with files. */
export function withAttachedFiles(text: string, files: string[]): string {
  return `${text || "Please review the attached files."}\n\nAttached files in your workspace (use your file or image-reading tools to inspect them):\n${files.map((file) => JSON.stringify(file)).join("\n")}`;
}

export type AttachOutcome = { text: string } | { error: string; status: 409 | 503 };

/** Writes a message's files into the machine named by `sandbox` and returns the text that points at them. */
export async function attachToMessage(
  ctx: AppContext,
  sandbox: { provider: string; id: string; externalId: string; workdir: string } | undefined,
  attachments: MessageAttachment[],
  text: string,
): Promise<AttachOutcome> {
  if (!sandbox) return { error: "This conversation has no agent workspace yet. Send the files once its agent has started.", status: 409 };
  try {
    const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
    const files = await writeMessageAttachments(driver, { externalId: sandbox.externalId, provider: driver.provider, workdir: sandbox.workdir }, attachments);
    return { text: withAttachedFiles(text, files) };
  } catch (error) {
    // A missing driver will not succeed on a retry; a failed transfer might.
    if (error instanceof SandboxDriverUnavailable) return { error: "This workspace cannot receive attachments from this server.", status: 409 };
    return { error: error instanceof Error ? error.message : "Could not attach files.", status: 503 };
  }
}

export type RunInputFile = { name: string; mime: string; key: string };

/** Keeps a first message's files until its run has a workspace. */
export async function stashRunInputs(ctx: Pick<AppContext, "artifacts">, runId: string, attachments: MessageAttachment[]): Promise<RunInputFile[]> {
  if (!ctx.artifacts) throw new Error("This server has no file storage, so it cannot keep files for a new conversation.");
  const files: RunInputFile[] = [];
  for (const [index, item] of attachments.entries()) {
    const key = `run-inputs/${runId}/${index + 1}-${item.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[._-]+/, "") || "file"}`;
    await ctx.artifacts.put(key, Buffer.from(item.data, "base64"), item.mime || "application/octet-stream");
    files.push({ name: item.name, mime: item.mime, key });
  }
  return files;
}

/** Moves a run's stashed files into its workspace and drops them from storage. */
export async function placeRunInputs(
  ctx: Pick<AppContext, "artifacts">,
  driver: SandboxDriver,
  handle: SandboxHandle,
  files: RunInputFile[],
): Promise<string[]> {
  if (!ctx.artifacts) throw new Error("no file storage is configured");
  const attachments: MessageAttachment[] = [];
  for (const file of files) {
    const data = await ctx.artifacts.get(file.key);
    if (!data) throw new Error(`${file.name} is missing from file storage`);
    attachments.push({ name: file.name, mime: file.mime, data: data.toString("base64") });
  }
  const placed = await writeMessageAttachments(driver, handle, attachments);
  await ctx.artifacts.remove(files.map((f) => f.key)).catch((err) => console.warn("could not remove a run's placed input files:", err));
  return placed;
}

/** Said in the transcript when a first message's files could not reach the workspace. */
export const RUN_INPUTS_NOT_PLACED = "The files sent with this message could not be copied into the workspace, so the agent starts without them.";
