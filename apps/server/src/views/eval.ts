/**
 * How well agents write views, from the conversations in a Bento database:
 * for each tool and model, how many of its views the app draws exactly as
 * written. The bar is 90%.
 *
 *   DATABASE_URL=... pnpm --filter @bento/server views:eval [days]
 *
 * Ask each agent the questions in docs/views-eval.md first, so there is
 * something to measure. Exits 1 when a tool and model with at least ten
 * views is under the bar. An answer is counted under the model its agent
 * has now, so measure before changing an agent's model.
 */
import { createPool } from "@bento/db";
import { asWrittenShare, emptyTally, tallyAnswer, type ViewTally } from "./measure.js";

const BAR = 0.9;
const ENOUGH_VIEWS = 10;

const days = Number(process.argv[2] ?? 30);
const url = process.env.DATABASE_URL;
if (!url || !Number.isInteger(days) || days <= 0) {
  console.error("Usage: DATABASE_URL=postgres://... views:eval [days]");
  process.exit(2);
}

const pool = createPool(url, { max: 1 });
const { rows } = await pool.query<{ cli: string; model: string; text: string }>(
  `select p.cli, p.model, e.payload->>'text' as text
     from run_events e
     join agent_runs r on r.id = e.run_id
     join agent_profiles p on p.id = r.agent_profile_id
    where e.type = 'message' and e.payload->>'role' = 'assistant'
      -- Only a card's own conversation is taught views: not a judge, a rebase or a swarm.
      and r.feature_id is not null and r.role = 'stage'
      and e.ts > now() - make_interval(days => $1)`,
  [days],
);
await pool.end();

const tallies = new Map<string, ViewTally>();
for (const row of rows) {
  const agent = `${row.cli} ${row.model || "default"}`;
  if (!tallies.has(agent)) tallies.set(agent, emptyTally());
  tallyAnswer(tallies.get(agent)!, row.text ?? "");
}

let under = false;
const percent = (share: number | null) => (share === null ? "none" : `${Math.round(share * 100)}%`);
console.log(`Views in agent answers over the last ${days} days.\n`);
console.table(
  [...tallies.entries()].map(([agent, t]) => {
    const share = asWrittenShare(t);
    if (share !== null && t.views >= ENOUGH_VIEWS && share < BAR) under = true;
    return {
      agent,
      "long answers": t.answers,
      "with a view": t.answers === 0 ? "none" : percent(t.withViews / t.answers),
      views: t.views,
      "as written": percent(share),
      "put right": t.putRight,
      "shown as code": t.refused,
    };
  }),
);
if (under) {
  console.error(`An agent with at least ${ENOUGH_VIEWS} views draws under ${BAR * 100}% of them as written.`);
  process.exit(1);
}
