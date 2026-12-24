import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { DEFAULT_PULL_REQUEST_TEMPLATE, PULL_REQUEST_TEMPLATE_MAX_CHARS, storedPullRequestTemplate } from "@bento/core";
import type { AppContext } from "../context.js";
import { githubConnectionFor } from "../github.js";
import { pullRequestTemplateFor, readSettings, shouldIncludeStageNotes, writeSettings } from "../settings.js";

export function githubRoutes(ctx: AppContext) {
  const routes = new Hono();

  /** `canPublish` says whether a GitHub token is saved or in the environment. */
  routes.get("/status", async (c) => c.json({ canPublish: Boolean(await githubConnectionFor(ctx)) }));

  /** What Bento puts into a pull request. */
  routes.get("/settings", async (c) =>
    c.json({
      includeStageNotesInPr: await shouldIncludeStageNotes(ctx),
      pullRequestTemplate: await pullRequestTemplateFor(ctx),
      defaultPullRequestTemplate: DEFAULT_PULL_REQUEST_TEMPLATE,
      canManage: true,
    }),
  );

  routes.patch(
    "/settings",
    zValidator(
      "json",
      z.object({
        includeStageNotesInPr: z.boolean().optional(),
        /** Null or empty puts Bento's default back. */
        pullRequestTemplate: z.string().max(PULL_REQUEST_TEMPLATE_MAX_CHARS).nullable().optional(),
      }),
    ),
    async (c) => {
      const input = c.req.valid("json");
      const next = {
        ...(await readSettings(ctx)),
        ...(input.includeStageNotesInPr !== undefined ? { includeStageNotesInPr: input.includeStageNotesInPr } : {}),
        ...(input.pullRequestTemplate !== undefined
          ? { pullRequestTemplate: storedPullRequestTemplate(input.pullRequestTemplate) }
          : {}),
      };
      await writeSettings(ctx, next);
      return c.json({
        includeStageNotesInPr: next.includeStageNotesInPr,
        pullRequestTemplate: next.pullRequestTemplate ?? DEFAULT_PULL_REQUEST_TEMPLATE,
      });
    },
  );

  return routes;
}
