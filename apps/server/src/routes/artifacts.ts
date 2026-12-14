import { Hono, type Context } from "hono";
import type { runArtifacts } from "@bento/db";
import type { AppContext } from "../context.js";
import { getAccessibleArtifact, getAccessibleSwarmArtifact } from "../access.js";
import { artifactPreviewPage, ARTIFACT_PREVIEW_POLICY } from "../artifact-preview.js";
import { requireSwarms } from "../orchestrator/swarm/gate.js";

/**
 * Serves one run artifact. Authorization is the run_artifacts row, through
 * the access helpers and the 404 convention; the store key never leaves the
 * server. Agents wrote every byte, so content gets nosniff and a sandboxing
 * CSP. Cards and swarms resolve through separate helpers: keep them apart.
 */

/** Types a browser may render at this URL: raster images and plain text. */
const INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "text/markdown"]);

/** The artifact's own filename, defanged for a header it travels inside. */
function headerSafeName(path: string): string {
  const base = path.split("/").pop() ?? "artifact";
  const safe = base.replaceAll(/[^\w.-]/g, "_");
  return safe || "artifact";
}


/** One artifact from either board, or null. Every refusal is the same 404. */
async function resolveArtifact(
  ctx: AppContext,
  c: Context,
): Promise<typeof runArtifacts.$inferSelect | null> {
  const id = c.req.param("id") ?? "";
  const card = await getAccessibleArtifact(ctx, c, id);
  if (card) return card;
  const swarm = await getAccessibleSwarmArtifact(ctx, c, id);
  if (!swarm) return null;
  // The same gate every swarm route asks, about the swarm's own team.
  return (await requireSwarms(ctx, c, swarm.swarm.organizationId)) ? null : swarm.artifact;
}

export function artifactRoutes(ctx: AppContext) {
  return new Hono()
    .get("/:id/preview", async (c) => {
      const artifact = await resolveArtifact(ctx, c);
      if (!artifact) return c.json({ error: "not found" }, 404);
      let bytes: Buffer | null = artifact.content !== null ? Buffer.from(artifact.content, "utf8") : null;
      if (bytes === null && artifact.storageKey) {
        if (!ctx.artifacts) return c.json({ error: "this deployment has no artifact storage configured" }, 503);
        bytes = await ctx.artifacts.get(artifact.storageKey);
      }
      if (bytes === null) return c.json({ error: "not found" }, 404);
      c.header("content-security-policy", ARTIFACT_PREVIEW_POLICY);
      c.header("x-content-type-options", "nosniff");
      c.header("referrer-policy", "no-referrer");
      c.header("cache-control", "no-store");
      return c.html(artifactPreviewPage(artifact, bytes));
    })
    .get("/:id", async (c) => {
      const artifact = await resolveArtifact(ctx, c);
      if (!artifact) return c.json({ error: "not found" }, 404);
      // Listed column by column, so a new column is added on purpose. No
      // store key.
      const { id, runId, featureId, swarmId, swarmTaskId, type, stageSlug, stageName, path, kind, mime, size, content, createdAt } =
        artifact;
      return c.json({
        id,
        runId,
        featureId,
        swarmId,
        swarmTaskId,
        type,
        stageSlug,
        stageName,
        path,
        kind,
        mime,
        size,
        content,
        createdAt,
      });
    })
    /**
     * Deliberately inside the tenant transaction: the hold is one capped
     * object read (25 MB), and the wrapper keeps row-level security on. Do
     * not move it out.
     */
    .get("/:id/content", async (c) => {
      const artifact = await resolveArtifact(ctx, c);
      if (!artifact) return c.json({ error: "not found" }, 404);

      // Artifacts are immutable, so the id is the strongest ETag there is.
      const etag = `"${artifact.id}"`;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304);

      let body: Buffer | null = artifact.content !== null ? Buffer.from(artifact.content, "utf8") : null;
      if (body === null && artifact.storageKey) {
        if (!ctx.artifacts) {
          return c.json({ error: "this deployment has no artifact storage configured" }, 503);
        }
        body = await ctx.artifacts.get(artifact.storageKey);
      }
      // The row outlived its bytes: the object was removed from the store.
      if (body === null) return c.json({ error: "not found" }, 404);

      c.header("content-type", artifact.mime);
      c.header("x-content-type-options", "nosniff");
      // Even opened directly, the response runs no script and has an opaque
      // origin.
      c.header("content-security-policy", "sandbox");
      c.header("cache-control", "private, max-age=3600");
      c.header("etag", etag);
      const mode = INLINE_MIMES.has(artifact.mime) ? "inline" : "attachment";
      c.header("content-disposition", `${mode}; filename="${headerSafeName(artifact.path)}"`);
      return c.body(new Uint8Array(body));
    });
}
