import { test } from "node:test";
import assert from "node:assert/strict";
import { asPipelineRun, isPipelineRun, type AgentRunRow } from "./pipeline-run.js";

function row(overrides: Partial<AgentRunRow>): AgentRunRow {
  return {
    id: "run-1",
    type: "pipeline",
    featureId: "feature-1",
    stageId: "stage-1",
    swarmId: null,
    swarmTaskId: null,
    organizationId: null,
    agentProfileId: "profile-1",
    role: "stage",
    ...overrides,
  } as AgentRunRow;
}

test("a card's run narrows to a pipeline run", () => {
  const run = row({});
  assert.equal(isPipelineRun(run), true);
  assert.equal(asPipelineRun(run).featureId, "feature-1");
});

test("a swarm's run is not a pipeline run", () => {
  const run = row({ type: "swarm", featureId: null, stageId: null, swarmId: "swarm-1", role: "worker" });
  assert.equal(isPipelineRun(run), false);
});

test("asPipelineRun says which run and which board it was", () => {
  // Loud on purpose: a quiet return would leave a swarm run parked on a
  // pipeline queue forever.
  const run = row({ id: "run-9", type: "swarm", featureId: null, stageId: null, swarmId: "swarm-1", role: "planner" });
  assert.throws(() => asPipelineRun(run), /run run-9 is a swarm run, not a pipeline run/);
});

test("a row whose discriminator disagrees with its columns is refused", () => {
  // The database refuses such a row (agent_runs_pipeline_shape). This checks
  // the guard reads the columns, not only the label.
  assert.equal(isPipelineRun(row({ featureId: null })), false);
  assert.equal(isPipelineRun(row({ stageId: null })), false);
});
