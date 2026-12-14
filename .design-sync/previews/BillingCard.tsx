import { BillingCard } from "@bento/web";
import { Surface } from "./_fixtures.js";

/**
 * The plan card without a billing backend. A 404 from `/api/billing/plan`
 * makes BillingCard remove itself, so the preview says what it is. Patching
 * `fetch` here breaks the module's evaluation, so the populated state is only
 * reachable on a hosted deployment.
 */
export function WithoutBilling() {
  return (
    <Surface>
      <div style={{ maxWidth: 640 }}>
        <p className="label">Plan</p>
        <p className="muted">
          Nothing below this line: on a deployment with no billing service, BillingCard removes
          itself rather than rendering an empty shell. Its populated state — plan, seats, live cards,
          and the upgrade action — appears only where <code>/api/billing/plan</code> answers.
        </p>
        <BillingCard />
      </div>
    </Surface>
  );
}
