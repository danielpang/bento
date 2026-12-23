import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { savedGitHubToken } from "../github.js";
import { actor } from "../middleware/actor.js";

export const FEEDBACK_REPOSITORY = "collective-sw/bento";

/** GitHub reads a prefilled issue from the address, which browsers cut past a few thousand characters. */
const PREFILL_BODY_MAX = 6000;

const feedbackBody = z.object({
  kind: z.enum(["bug", "idea"]),
  title: z.string().trim().min(1).max(200),
  details: z.string().trim().max(20000).default(""),
  app: z.string().trim().max(100).optional(),
  os: z.string().trim().max(100).optional(),
});

export type Feedback = z.infer<typeof feedbackBody>;

export type FeedbackResult =
  | { created: true; number: number; url: string }
  | { created: false; url: string; reason: "no_token" | "refused" | "unreachable" };

const LABEL = { bug: "bug", idea: "enhancement" } as const;

export function issueBody(f: Feedback): string {
  const sent = [f.app, f.os].filter(Boolean).join(" on ");
  const footer = sent ? `\n\n---\nSent from ${sent}.` : "";
  return `${f.details || "_No details given._"}${footer}`;
}

/** GitHub's new issue page with the feedback filled in, for the person to submit as themselves. */
export function prefilledIssueUrl(f: Feedback): string {
  const body = issueBody(f);
  // The repository turns blank issues off, which would send the page to the
  // template chooser and drop the prefill, so it names a template.
  const params = new URLSearchParams({
    template: "feedback.md",
    title: f.title,
    body: body.length > PREFILL_BODY_MAX ? `${body.slice(0, PREFILL_BODY_MAX)}\n\n_(cut to fit the address)_` : body,
    labels: LABEL[f.kind],
  });
  return `https://github.com/${FEEDBACK_REPOSITORY}/issues/new?${params}`;
}

/**
 * Files feedback as an issue on Bento's repository with the local server's
 * GitHub token, so it is the person's own issue. Without a token that can,
 * the answer is the prefilled page for them to submit. Outside the tenant
 * transaction, because it waits on GitHub. A shared server never files with
 * a team's token: the issue is a person's, not the team's.
 */
export function feedbackRoutes(ctx: AppContext) {
  return new Hono().post("/", zValidator("json", feedbackBody), async (c) => {
    const feedback = c.req.valid("json");
    const fallback = (reason: "no_token" | "refused" | "unreachable"): FeedbackResult => ({
      created: false,
      url: prefilledIssueUrl(feedback),
      reason,
    });
    const token = ctx.env.BENTO_MODE === "multi" ? undefined : await savedGitHubToken(ctx, null);
    if (!token) return c.json(fallback("no_token"));

    let response: Response;
    try {
      response = await fetch(`https://api.github.com/repos/${FEEDBACK_REPOSITORY}/issues`, {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
        },
        // GitHub drops the label for someone without push access, and files the issue anyway.
        body: JSON.stringify({ title: feedback.title, body: issueBody(feedback), labels: [LABEL[feedback.kind]] }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      console.warn("[feedback] GitHub could not be reached:", err);
      return c.json(fallback("unreachable"));
    }
    if (!response.ok) {
      console.warn(`[feedback] GitHub refused the issue with ${response.status}`);
      return c.json(fallback("refused"));
    }
    const issue = (await response.json()) as { number: number; html_url: string };
    ctx.analytics?.capture({ event: "feedback sent", userId: actor(c), properties: { kind: feedback.kind } });
    return c.json({ created: true, number: issue.number, url: issue.html_url } satisfies FeedbackResult);
  });
}
