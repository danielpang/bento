import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { stageArtifactPath, WORKSPACE_ARTIFACT_DIR } from "@bento/core";
import { runArtifacts } from "@bento/db";
import { collectExec, type SandboxDriver, type SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";

/**
 * Captures what a successful run produced for people into run_artifacts: the
 * stage write-up at docs/bento/<slug>.md (read from the sandbox, so unpushed
 * branches work) and the workspace artifacts/ directory. Uses only
 * driver.exec and portable shell. A capture failure must never fail the run.
 */

/** Per file cap, against a surprise storage bill. */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
/** Per run cap on captured files. */
export const MAX_ARTIFACTS_PER_RUN = 20;
/** What an agent leaves untracked in a checkout that is kept as an artifact. */
const UNTRACKED_MEDIA = ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.pdf"];
const MAX_UNTRACKED_PER_REPO = 10;
/** Text up to this size stays inline in Postgres. */
const INLINE_CAP_BYTES = 1024 * 1024;
const EXEC_TIMEOUT_MS = 60_000;

export type ArtifactKind = "markdown" | "mermaid" | "image" | "html" | "theme" | "file";

/** A theme for the desktop app, which reads it as data and is the only judge of it. */
export const THEME_ARTIFACT_SUFFIX = ".bentotheme.json";

interface Classified {
  kind: ArtifactKind;
  mime: string;
  /** Text renders inline from Postgres; binary goes to the store. */
  text: boolean;
}

/**
 * By extension: the kind only picks a viewer. SVG is "file", never "image":
 * it can carry script, so it is downloaded, not rendered.
 */
export function classifyArtifact(path: string): Classified {
  if (path.toLowerCase().endsWith(THEME_ARTIFACT_SUFFIX)) {
    return { kind: "theme", mime: "application/json", text: true };
  }
  const ext = (/\.[A-Za-z0-9]+$/.exec(path)?.[0] ?? "").toLowerCase();
  switch (ext) {
    case ".md":
    case ".markdown":
      return { kind: "markdown", mime: "text/markdown", text: true };
    case ".mmd":
    case ".mermaid":
      return { kind: "mermaid", mime: "text/plain", text: true };
    case ".html":
    case ".htm":
      return { kind: "html", mime: "text/html", text: true };
    case ".png":
      return { kind: "image", mime: "image/png", text: false };
    case ".jpg":
    case ".jpeg":
      return { kind: "image", mime: "image/jpeg", text: false };
    case ".gif":
      return { kind: "image", mime: "image/gif", text: false };
    case ".webp":
      return { kind: "image", mime: "image/webp", text: false };
    case ".txt":
      return { kind: "file", mime: "text/plain", text: true };
    case ".pdf":
      return { kind: "file", mime: "application/pdf", text: false };
    default:
      return { kind: "file", mime: "application/octet-stream", text: false };
  }
}

/** The artifact's owner: a card, or a swarm and its plan node. Exactly one. */
export type ArtifactOwner =
  | { featureId: string }
  | { swarmId: string; swarmTaskId?: string | null };

/** The store key for one artifact. The org prefix is bookkeeping, not authority. */
export function artifactStorageKey(
  organizationId: string | null,
  owner: ArtifactOwner,
  runId: string,
  artifactId: string,
): string {
  const scope = "featureId" in owner ? `feature/${owner.featureId}` : `swarm/${owner.swarmId}`;
  return `org/${organizationId ?? "local"}/${scope}/run/${runId}/${artifactId}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface CaptureArgs {
  runId: string;
  owner: ArtifactOwner;
  organizationId: string | null;
  stageSlug: string;
  stageName: string;
  driver: SandboxDriver;
  handle: SandboxHandle;
  repositories: { name: string; mountPath: string }[];
  say: (text: string) => Promise<void>;
  /** Writes a system line that names the files it announces. */
  sayKept?: (text: string, artifacts: KeptArtifact[]) => Promise<void>;
}

export type KeptArtifact = { id: string; path: string; kind: string; mime: string };

export async function captureRunArtifacts(ctx: AppContext, args: CaptureArgs): Promise<void> {
  try {
    await capture(ctx, args);
  } catch (err) {
    // Losing attachments is worth a log line, not a failed run.
    console.error(`artifact capture failed for run ${args.runId}:`, err);
    ctx.analytics?.captureException(err, null, args.organizationId, {
      run_id: args.runId,
      ...("featureId" in args.owner
        ? { feature_id: args.owner.featureId }
        : { swarm_id: args.owner.swarmId }),
      source: "artifact_capture",
    });
    await args.say(`Could not save this run's artifacts: ${err instanceof Error ? err.message : String(err)}`).catch(() => {});
  }
}

async function capture(ctx: AppContext, args: CaptureArgs): Promise<void> {
  const sh = async (script: string) =>
    collectExec(args.driver.exec(args.handle, ["sh", "-c", script], { timeoutMs: EXEC_TIMEOUT_MS }));

  /** Candidate files, write-ups first so the cap falls on extras. */
  const writeUp = stageArtifactPath(args.stageSlug);
  const candidates: { abs: string; display: string; fromArtifactDir: boolean; untracked?: boolean }[] = args.repositories.map((repo) => ({
    abs: `${repo.mountPath}/${writeUp}`,
    display: args.repositories.length > 1 ? `${repo.name}/${writeUp}` : writeUp,
    fromArtifactDir: false,
  }));

  const artifactDir = `${args.handle.workdir}/${WORKSPACE_ARTIFACT_DIR}`;
  // Nothing under a .git is ever an artifact: a repository row older than the
  // reserved name could still check out here, and capture deletes what it
  // keeps.
  const listing = await sh(
    `[ -d ${shellQuote(artifactDir)} ] || exit 0; find ${shellQuote(artifactDir)} -type f -not -path '*/.git/*' | sort`,
  );
  const listed = listing.exitCode === 0
    ? listing.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
    : [];
  for (const abs of listed) {
    // A path containing a newline arrives as two garbage lines; both fail the
    // -f probe and are skipped.
    candidates.push({
      abs,
      display: `${WORKSPACE_ARTIFACT_DIR}/${abs.slice(artifactDir.length + 1)}`,
      fromArtifactDir: true,
    });
  }

  // Images and PDFs the agent made in a checkout instead of the artifacts
  // directory. They stay where they are: the agent may mean to commit them.
  for (const repo of args.repositories) {
    const untracked = await sh(
      `cd ${shellQuote(repo.mountPath)} 2>/dev/null && git ls-files --others --exclude-standard -- ${UNTRACKED_MEDIA.map((glob) => shellQuote(`:(icase)${glob}`)).join(" ")} 2>/dev/null | head -n ${MAX_UNTRACKED_PER_REPO}`,
    );
    if (untracked.exitCode !== 0) continue;
    for (const rel of untracked.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
      // git quotes a path with unusual characters; such a path is skipped.
      if (rel.startsWith('"')) continue;
      candidates.push({
        abs: `${repo.mountPath}/${rel}`,
        display: args.repositories.length > 1 ? `${repo.name}/${rel}` : rel,
        fromArtifactDir: false,
        untracked: true,
      });
    }
  }

  const overflow = candidates.length - MAX_ARTIFACTS_PER_RUN;
  if (overflow > 0) {
    candidates.length = MAX_ARTIFACTS_PER_RUN;
    await args.say(
      `This run produced more than ${MAX_ARTIFACTS_PER_RUN} artifacts; the ${overflow} beyond that were left in the sandbox.`,
    );
  }

  const kept: KeptArtifact[] = [];
  const captured: { abs: string }[] = [];
  for (const candidate of candidates) {
    /**
     * One exec answers size, then bytes only when they fit. Exit 3 means
     * "absent", normal for a write-up.
     */
    // base64 reads stdin: BSD base64 (the local driver on a Mac) has no
    // positional file form.
    const probe = await sh(
      `f=${shellQuote(candidate.abs)}; [ -f "$f" ] || exit 3; wc -c < "$f"; ` +
        `if [ "$(wc -c < "$f")" -le ${MAX_ARTIFACT_BYTES} ]; then base64 < "$f"; fi`,
    );
    if (probe.exitCode === 3) continue;
    if (probe.exitCode !== 0) {
      await args.say(`Could not read ${candidate.display} from the sandbox, so it was not saved.`);
      continue;
    }
    const newline = probe.stdout.indexOf("\n");
    const size = Number((newline === -1 ? probe.stdout : probe.stdout.slice(0, newline)).trim());
    if (!Number.isSafeInteger(size)) continue;
    if (size > MAX_ARTIFACT_BYTES) {
      await args.say(
        `${candidate.display} is ${Math.round(size / 1024 / 1024)} MB, over the ${Math.round(MAX_ARTIFACT_BYTES / 1024 / 1024)} MB artifact limit, so it was left in the sandbox.`,
      );
      continue;
    }
    const data = Buffer.from(probe.stdout.slice(newline + 1).replaceAll(/\s+/g, ""), "base64");

    /** An unchanged write-up read back by a judge or resume run is not stored again. */
    const [latest] = await ctx.db
      .select({ content: runArtifacts.content, size: runArtifacts.size })
      .from(runArtifacts)
      .where(and(ownerFilter(args.owner), eq(runArtifacts.path, candidate.display)))
      .orderBy(desc(runArtifacts.createdAt))
      .limit(1);
    if (
      latest &&
      latest.content !== null &&
      latest.size === data.byteLength &&
      latest.content === data.toString("utf8")
    ) {
      // Already on the card, but the file still leaves the artifacts
      // directory, or every later run would read it again.
      if (candidate.fromArtifactDir) captured.push({ abs: candidate.abs });
      continue;
    }

    // An untracked file is listed again after every turn; one already kept at
    // this size is the same file.
    if (candidate.untracked && latest && latest.size === data.byteLength) continue;

    const classified = classifyArtifact(candidate.display);
    const id = randomUUID();
    const inline = classified.text && data.byteLength <= INLINE_CAP_BYTES;
    let storageKey: string | null = null;
    if (!inline) {
      if (!ctx.artifacts) {
        await args.say(
          `${candidate.display} was not saved: this deployment has no artifact storage configured for binary files.`,
        );
        continue;
      }
      storageKey = artifactStorageKey(args.organizationId, args.owner, args.runId, id);
      await ctx.artifacts.put(storageKey, data, classified.mime);
    }

    // organization_id is left to the insert trigger, which derives it from
    // the run.
    await ctx.db.insert(runArtifacts).values({
      id,
      runId: args.runId,
      // States which board the artifact belongs to.
      type: "featureId" in args.owner ? "pipeline" : "swarm",
      ...args.owner,
      stageSlug: args.stageSlug,
      stageName: args.stageName,
      path: candidate.display,
      kind: classified.kind,
      mime: classified.mime,
      size: data.byteLength,
      content: inline ? data.toString("utf8") : null,
      storageKey,
    });
    kept.push({ id, path: candidate.display, kind: classified.kind, mime: classified.mime });
    if (candidate.fromArtifactDir) captured.push({ abs: candidate.abs });
  }

  /**
   * Captured files leave the artifacts directory so the next run does not
   * capture them again. Committed write-ups stay.
   */
  if (captured.length > 0) {
    await sh(`rm -f ${captured.map((f) => shellQuote(f.abs)).join(" ")}`).catch(() => {});
  }

  if (kept.length > 0) {
    const named = kept.slice(0, 5).map((a) => a.path).join(", ");
    await (args.sayKept ?? args.say)(
      `Kept ${kept.length} artifact${kept.length === 1 ? "" : "s"} from this run: ${named}${kept.length > 5 ? ", ..." : ""}. They are on the card under Artifacts.`,
      kept,
    );
  }
}

/**
 * The owner's artifacts as a WHERE clause. Dedupe is per task when the owner
 * names one (two leaves may produce the same file), else over the swarm's
 * task-less runs.
 */
function ownerFilter(owner: ArtifactOwner) {
  if ("featureId" in owner) return eq(runArtifacts.featureId, owner.featureId);
  return and(
    eq(runArtifacts.swarmId, owner.swarmId),
    owner.swarmTaskId
      ? eq(runArtifacts.swarmTaskId, owner.swarmTaskId)
      : isNull(runArtifacts.swarmTaskId),
  );
}
