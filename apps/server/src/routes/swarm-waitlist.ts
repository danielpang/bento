import { Hono } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import { user } from "@bento/db";
import type { AppContext } from "../context.js";
import { createMailer, LoggingMailer, swarmWaitlistMessage, type Mailer } from "../mail.js";
import { actor } from "../middleware/actor.js";
import { githubLogin } from "../github-user.js";
import { swarmAccessFor } from "../swarm-access.js";

export const SWARM_WAITLIST_EMAIL = "waitlist@usebento.ai";

/**
 * Asks to join the hosted swarms waitlist, by mail. The sender is looked up,
 * never taken from the body. Refused without SMTP; a repeat sends no second
 * mail.
 */
export function swarmWaitlistRoutes(ctx: AppContext, mailer: Mailer = createMailer(ctx.env)) {
  return new Hono().post("/", async (c) => {
    if (mailer instanceof LoggingMailer) return c.json({ error: "mail is not configured on this server" }, 503);

    const userId = actor(c);
    const access = await swarmAccessFor(ctx, userId);
    if (access === "unavailable") return c.json({ error: "swarm access could not be checked, try again" }, 503);
    if (access === "open") return c.json({ error: "already allowed" }, 409);
    // Claimed before the mail goes, so a double click sends one.
    const [sender] = await ctx.db
      .update(user)
      .set({ swarmWaitlistRequestedAt: new Date() })
      .where(and(eq(user.id, userId), isNull(user.swarmWaitlistRequestedAt)))
      .returning({ name: user.name, email: user.email });
    if (!sender) return c.json({ ok: true as const, alreadyJoined: true });

    try {
      await mailer.send(
        swarmWaitlistMessage({
          to: SWARM_WAITLIST_EMAIL,
          senderName: sender.name,
          senderEmail: sender.email,
          githubUsername: await githubLogin(ctx, userId),
          appUrl: ctx.env.BETTER_AUTH_URL.replace(/\/$/, ""),
        }),
      );
    } catch (err) {
      await ctx.db.update(user).set({ swarmWaitlistRequestedAt: null }).where(eq(user.id, userId));
      ctx.analytics?.captureException(err, userId, null, { source: "swarm_waitlist" });
      return c.json({ error: "could not send" }, 502);
    }
    ctx.analytics?.capture({ event: "swarm waitlist joined", userId });
    return c.json({ ok: true as const, alreadyJoined: false });
  });
}
