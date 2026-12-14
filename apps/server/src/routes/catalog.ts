import { Hono } from "hono";
import { MODEL_CATALOG, agentCli } from "@bento/core";
import { AgentModelLists } from "../agent-models.js";

/**
 * The provider and model catalog, with list prices in dollars per million
 * tokens. Public on purpose: it is the same for every tenant. A daily job
 * refetches models.dev and the AI Gateway; the committed snapshot serves
 * until a fetch succeeds.
 */
export function catalogRoutes(options: { askClis: boolean }) {
  const lists = new AgentModelLists(options.askClis);
  return new Hono()
    .get("/models", (c) => c.json(MODEL_CATALOG))
    /**
     * One coding agent's models, from its CLI where possible, else the
     * catalog (see agent-models.ts). `?refresh=1` asks the CLI again, at most
     * once a minute and only for the console or an app: the route needs no
     * sign in, so another site's page could otherwise start CLIs here.
     */
    .get("/models/:cli", async (c) => {
      const cli = agentCli.safeParse(c.req.param("cli"));
      if (!cli.success) return c.json({ error: "not found" }, 404);
      const site = c.req.header("sec-fetch-site");
      const ownSite = site === undefined || site === "same-origin" || site === "same-site" || site === "none";
      return c.json(await lists.get(cli.data, ownSite && c.req.query("refresh") === "1"));
    });
}
