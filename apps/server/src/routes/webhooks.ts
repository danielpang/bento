import { Hono } from "hono";
import { parseIssueWebhook, verifyLinearWebhookSignature } from "@bento/linear";
import type { AppContext } from "../context.js";
import { linearConnectionRow } from "../linear.js";

export function webhookRoutes(ctx: AppContext) {
  return new Hono()
    /**
     * Linear webhooks. The org id is in the path: Linear's payload names no
     * tenant, and each org has its own secret.
     */
    .post("/linear/:orgId", async (c) => {
      const orgParam = c.req.param("orgId");
      const organizationId = orgParam === "local" ? null : orgParam;
      const connection = await linearConnectionRow(ctx, organizationId);
      if (!connection?.encryptedWebhookSecret) return c.json({ error: "webhooks not configured" }, 503);

      let secret: string;
      try {
        secret = ctx.secretBox.decrypt(connection.encryptedWebhookSecret);
      } catch {
        return c.json({ error: "webhooks not configured" }, 503);
      }
      const raw = await c.req.text();
      if (!verifyLinearWebhookSignature(secret, raw, c.req.header("linear-signature"))) {
        return c.json({ error: "invalid signature" }, 401);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return c.json({ error: "invalid payload" }, 400);
      }
      const event = parseIssueWebhook(payload);
      if (!event) return c.json({ ok: true, matched: 0 });

      await ctx.boss.send("linear.inbound", {
        organizationId,
        action: event.action,
        issue: event.data,
      });
      return c.json({ ok: true, matched: 1 });
    });
}
