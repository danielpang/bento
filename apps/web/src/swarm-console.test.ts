import type { RecordedRunEvent } from "@bento/core";
import { SANDBOX_CAPACITY_MESSAGE } from "@bento/core";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BentoClient } from "@bento/api-client";
import { BetaTestersScope } from "./beta.js";
import { SwarmSubscribe, SwarmUnavailable, SwarmWaitlist } from "./components/SwarmGatePage.js";
import { BoardModeToggle } from "./components/BoardModeToggle.js";
import { MergeQueue } from "./components/MergeQueue.js";
import { SwarmStrip } from "./components/SwarmStrip.js";
import { SwarmComposer } from "./components/SwarmComposer.js";
import { SwarmPageSkeleton } from "./components/Skeleton.js";
import { SwarmTree } from "./components/SwarmTree.js";
import { SwarmOutline } from "./components/SwarmOutline.js";
import { SwarmPlannerStep } from "./components/SwarmPlannerStep.js";
import { SwarmNodeDrawer } from "./components/SwarmNodeDrawer.js";
import { EarlierPlannerNotice, RunConversationRows, SwarmRunOutput, SwarmRunOutputDrawer, SwarmWorkerOutputDrawer } from "./components/SwarmRunOutput.js";
import type { SwarmPlannerMessage } from "./swarm/client.js";
import { publishOffer, stackedPullRequests, SwarmArtifacts, SwarmPage, SwarmPlanBrief, WorkerStepper } from "./components/SwarmPage.js";
import { ceilingRefusal, reopenEffectLines } from "./components/ReopenDialog.js";
import {
  DEFAULT_RUN_SETTINGS,
  SwarmRunSettingsFields,
  draftFrom,
  runSettingsSummary,
  settingsFrom,
} from "./components/SwarmSettingsFields.js";
import { modeSurfaces } from "./swarm/plan.js";
import { memoryStorage } from "./swarm/view-state.js";
import { canReopen } from "./swarm/status.js";
import { seedSwarms } from "./swarm/fixtures.js";
import { buildSwarmModel, visibleNodes } from "./swarm/layout.js";
import { searchSwarmNodes } from "./swarm/search.js";
import type { SwarmDetail, SwarmLanding, SwarmPlannerRun, SwarmStatus, SwarmSummary, SwarmTask } from "./swarm/types.js";
import { markDoneConfirmText, WORKER_QUIET_HINT_MS, workerQuietMs } from "./components/SwarmNodeDrawer.js";
import { backoffMinutes, mergeQueueView } from "./components/MergeQueue.js";
import { checksFailedAfterLanding, idleWords, leafStartBlocker } from "./swarm/waiting.js";
import { taskActionRefusal } from "./swarm/status.js";
import { readFileSync, readdirSync } from "node:fs";

/**
 * What the swarm console actually puts on the screen.
 *
 * Rendered to markup rather than driven in a browser, the way the
 * rest of this suite works. These cover the parts a person can see
 * and the two rules that must hold whatever the agent wrote: text is
 * text, and no dash reaches a reader.
 */

function tasks(): SwarmTask[] {
  const base = (
    id: string,
    parentId: string | null,
    nodeType: "plan" | "leaf",
    status: SwarmTask["status"],
    extra: Partial<SwarmTask> = {},
  ): SwarmTask => ({
    id,
    parentId,
    position: extra.position ?? 0,
    title: extra.title ?? id,
    description: extra.description ?? "",
    nodeType,
    status,
    attention: extra.attention ?? "none",
    weight: extra.weight ?? 1,
    assignedRunId: extra.assignedRunId ?? null,
    agentProfileId: extra.agentProfileId ?? null,
    branchName: extra.branchName ?? null,
    cost: extra.cost ?? { measuredUsd: 0, estimatedUsd: 0, assumedUsd: 0 , notionalUsd: 0},
    flags: extra.flags ?? {},
    report: extra.report ?? null,
    acceptanceCriteria: extra.acceptanceCriteria ?? [],
    followUpInstruction: extra.followUpInstruction ?? null,
    startedAt: extra.startedAt ?? null,
    endedAt: extra.endedAt ?? null,
    commits: extra.commits ?? [],
  });
  return [
    base("root", null, "plan", "working", { title: "Ship the new checkout" }),
    base("shipped", "root", "plan", "done", { title: "Cart", position: 0 }),
    base("s1", "shipped", "leaf", "done", { title: "Line item totals", position: 0 }),
    base("slow", "root", "leaf", "working", {
      title: "Refund path",
      position: 1,
      attention: "long_running",
      assignedRunId: "run-slow",
      cost: { measuredUsd: 0.5, estimatedUsd: 0.2, assumedUsd: 0 , notionalUsd: 0},
      startedAt: new Date(0).toISOString(),
    }),
  ];
}

const model = buildSwarmModel(tasks(), { now: 60 * 60 * 1000 });

test("tree search reveals and highlights folded matches without changing manual folds", () => {
  const rows = tasks();
  const folded = ["root"];
  const before = buildSwarmModel(rows, { folded, now: 0 });
  assert.equal(before.byId.get("s1")?.hidden, true);
  const search = searchSwarmNodes(rows, "line totals");
  const searched = buildSwarmModel(rows, {
    expanded: search.revealIds,
    folded: folded.filter((id) => !search.revealIds.has(id)),
    now: 0,
  });
  assert.equal(searched.byId.get("s1")?.hidden, false);
  const html = renderToStaticMarkup(createElement(SwarmTree, {
    model: searched, selectedId: null, onSelect: () => {}, onToggle: () => {},
    search: { query: "line totals", matchIds: search.matchIds, onChange: () => {} },
  }));
  assert.match(html, /role="search"/);
  assert.match(html, /type="search" aria-label="Search nodes"/);
  assert.match(html, /aria-label="Match 1 of 1"/);
  assert.match(html, /aria-label="Previous matching node"/);
  assert.match(html, /aria-label="Next matching node"/);
  assert.match(html, /aria-label="Clear node search"/);
  assert.ok(html.indexOf('aria-label="Search nodes"') < html.indexOf('class="swarm-tree-content"'), "search sits above the transformed canvas");
  assert.equal((html.match(/data-search-match=""/g) ?? []).length, 1);
  assert.equal((html.match(/data-search-active=""/g) ?? []).length, 1);
  assert.equal((html.match(/data-node-id=/g) ?? []).length, visibleNodes(searched).length, "search highlights, not filters");
  const cleared = searchSwarmNodes(rows, "");
  const restored = buildSwarmModel(rows, {
    expanded: cleared.revealIds, folded: folded.filter((id) => !cleared.revealIds.has(id)), now: 0,
  });
  assert.deepEqual(visibleNodes(restored).map((node) => node.id), visibleNodes(before).map((node) => node.id));
  assert.deepEqual(folded, ["root"]);
});

test("tree search explains no matches and disables result navigation", () => {
  const search = searchSwarmNodes(tasks(), "nothing-matches");
  const html = renderToStaticMarkup(createElement(SwarmTree, {
    model, selectedId: null, onSelect: () => {}, onToggle: () => {},
    search: { query: "nothing-matches", matchIds: search.matchIds, onChange: () => {} },
  }));
  assert.match(html, /No matching nodes/);
  assert.match(html, /aria-label="Next matching node"[^>]*disabled/);
  assert.doesNotMatch(html, /data-search-match=/);
});

function summary(id: string, over: Partial<SwarmSummary> = {}): SwarmSummary {
  return {
    id,
    projectId: "p1",
    name: over.name ?? id,
    status: over.status ?? "running",
    createdAt: over.createdAt ?? "2026-01-01T00:00:00.000Z",
    archivedAt: over.archivedAt ?? null,
    lastOpenedAt: null,
    completion: over.completion ?? 0.5,
  };
}

/** Dashes are banned in user facing copy, so no rendering may carry one. */
function assertNoDashes(html: string, where: string) {
  assert.ok(!html.includes("—"), `em dash in ${where}`);
  assert.ok(!html.includes("–"), `en dash in ${where}`);
}

test("the swarm switcher shows the selected swarm with one completion icon", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmStrip, {
      swarms: [
        summary("b", { name: "Second", createdAt: "2026-02-01T00:00:00.000Z" }),
        summary("a", { name: "First", createdAt: "2026-01-01T00:00:00.000Z" }),
      ],
      selectedId: "a",
      onSelect: () => {},
      onNew: () => {},
    }),
  );
  assert.match(html, /aria-label="Switch swarm, current: First"/);
  assert.equal(html.match(/class="swarm-switcher-trigger"/g)?.length, 1);
  assert.match(html, /aria-label="50% done"/);
  assert.match(html, /class="ring"[^>]*data-tone="running"/);
  assert.doesNotMatch(html, /class="dot"/);
  assertNoDashes(html, "the switcher");
});

test("an archived swarm opened by a link appears in the switcher", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmStrip, {
      swarms: [
        summary("live", { name: "Checkout" }),
        summary("old", { name: "Queue spike", archivedAt: "2026-03-01T00:00:00.000Z" }),
      ],
      selectedId: "old",
      onSelect: () => {},
      onNew: () => {},
    }),
  );
  assert.match(html, /aria-label="Switch swarm, current: Queue spike"/);
  assert.match(html, /Queue spike/);
  assert.doesNotMatch(html, /tab-row/);
});

test("a project with no swarms still has a switcher trigger", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmStrip, {
      swarms: [],
      selectedId: null,
      onSelect: () => {},
      onNew: () => {},
    }),
  );
  assert.match(html, /aria-label="Choose a swarm"/);
});

test("a loading swarm draws the swarm page's shape, not the board's lanes", () => {
  const html = renderToStaticMarkup(createElement(SwarmPageSkeleton));
  assert.match(html, /role="status">Loading swarm</);
  assert.match(html, /class="swarm-title-row"/);
  assert.match(html, /class="swarm-stats"/);
  assert.match(html, /class="swarm-body"/);
  assert.match(html, /class="swarm-viewbar"/);
  assert.equal(html.match(/class="swarm-skeleton-node"/g)?.length, 4, "a root and three children");
  assert.equal(html.match(/class="swarm-edge swarm-skeleton-edge"/g)?.length, 3, "one edge per child");
  assert.doesNotMatch(html, /class="lane"/);
  assert.doesNotMatch(html, /<button/, "nothing on a skeleton is clickable");
});

test("a project with no swarms opens on the composer, and Create waits for a goal", () => {
  const props = {
    projectId: "p1",
    agents: AGENTS,
    surfaces: modeSurfaces("multi"),
    onCreate: async () => {},
  };
  const html = renderToStaticMarkup(createElement(SwarmComposer, props));
  assert.match(html, /What should the swarm build\?/);
  assert.match(html, /aria-label="Goal"|>Goal</, "the goal field is labelled");
  assert.equal(html.match(/aria-label="Create swarm"/g)?.length, 1, "exactly one way to create");
  assert.match(html, /aria-label="Create swarm"[^>]*disabled=""/, "and it waits for a goal");
  assert.match(html, /Planner agent: Swarm Planner/, "the install's own planner is the default");
  assert.match(html, /Worker agent: Swarm Worker/);
  assert.match(html, /Attachments are the plan/);
  assert.doesNotMatch(html, /Recent swarms/, "nothing to list before the first swarm");
  assertNoDashes(html, "the composer");

  const missing = renderToStaticMarkup(createElement(SwarmComposer, { ...props, repositoriesMissing: true, onAddRepository: () => {} }));
  assert.match(missing, /class="swarm-composer-blocked" role="status"><span>A swarm needs a repository to work in/, "a project with no repository still says so");
  assert.match(missing, />Add a repository<\/button>/, "and offers the fix");
  assert.match(missing, /aria-label="Create swarm"[^>]*disabled=""/, "and Create stays disabled");

  const recent = renderToStaticMarkup(createElement(SwarmComposer, {
    ...props,
    now: NOW,
    swarms: [
      summary("old", { name: "Older", createdAt: new Date(NOW - 3 * 60 * 60 * 1000).toISOString() }),
      summary("new", { name: "Newer", createdAt: new Date(NOW - 40 * 60 * 1000).toISOString() }),
    ],
  }));
  assert.match(recent, /Recent swarms/);
  assert.ok(recent.indexOf("Newer") < recent.indexOf("Older"), "newest first");
  assert.match(recent, />40m ago</);
  assert.match(recent, />3h ago</);
  assertNoDashes(recent, "the recent swarms");
});

test("the tree draws a card per visible node, at the position the model gave it", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  assert.match(html, /Ship the new checkout/);
  assert.match(html, /Refund path/);
  // The done subtree is one filled node, and its child is not drawn.
  assert.ok(!html.includes("Line item totals"));
  assert.match(html, /data-collapsed/);
  assert.match(html, /1 done/);
  // Positions come from the layout, in pixels, inset by the stage's
  // own padding: two leaves a pitch apart, the parent centred over
  // them, and each row a pitch below the last.
  assert.match(html, /left:24px;top:196px/);
  assert.match(html, /left:240px;top:196px/);
  assert.match(html, /left:132px;top:24px/);
  // One edge per drawn parent and child, as a bezier.
  assert.equal(html.match(/<path d="M /g)?.length, 2);
  assertNoDashes(html, "the tree");
});

test("the planner and its failure appear in both views before the plan exists", () => {
  const empty = buildSwarmModel([]);
  const plannerRun = {
    id: "run-1",
    status: "failed" as const,
    error: "Base branch main was not found.",
    agent: { name: "Swarm Planner", cli: "claude-code", model: "opus" },
    queuedAt: "2026-09-26T12:00:00.000Z",
    startedAt: null,
    endedAt: "2026-09-26T12:00:02.000Z",
  };
  const tree = renderToStaticMarkup(createElement(SwarmTree, {
    model: empty, plannerRun, selectedId: null, onSelect: () => {}, onToggle: () => {}, onRetryPlanner: () => {}, onOpenPlannerOutput: () => {}, canRetryPlanner: true, now: 0,
  }));
  const outline = renderToStaticMarkup(createElement(SwarmOutline, {
    model: empty, plannerRun, selectedId: null, onSelect: () => {}, onRetryPlanner: () => {}, onOpenPlannerOutput: () => {}, canRetryPlanner: true, now: 0,
  }));
  assert.doesNotMatch(tree, /Diagram line meanings|Tree view controls/, "empty plans have no lines or nodes to explain");
  for (const html of [tree, outline]) {
    assert.match(html, /Planner agent/);
    assert.match(html, /Swarm Planner/);
    assert.match(html, /The planner stopped before finishing the plan/);
    assert.match(html, /Open details/);
    assert.doesNotMatch(html, /Base branch main was not found|Message planner/);
  }
});

const planFile = (id: string, name: string, size: number) => ({
  id,
  position: 0,
  kind: "file" as const,
  name,
  url: null,
  mime: "text/css",
  media: "text" as const,
  size,
  hasText: true,
  byteSize: null,
  contentPath: `/api/swarms/s/plan-sources/${id}/content`,
});

test("an existing plan lists the file and not how many characters it holds", () => {
  const html = renderToStaticMarkup(createElement(SwarmPlanBrief, {
    planMode: "existing",
    sources: [planFile("src-1", "hub.css", 12463)],
  }));
  assert.match(html, /hub\.css/);
  assert.match(html, />File: </, "what it is, for a reader that cannot see the mark");
  assert.doesNotMatch(html, /characters|12,463/);
  assert.match(html, /href="\/api\/swarms\/s\/plan-sources\/src-1\/content"/, "a pill opens the file");
});

test("every plan source is its own pill, opening at its address or its content route", () => {
  const html = renderToStaticMarkup(createElement(SwarmPlanBrief, {
    planMode: "existing",
    sources: [
      planFile("src-1", "hub.css", 12463),
      planFile("src-2", "hub.js", 8402),
      planFile("src-3", "index.html", 3104),
      {
        id: "src-4",
        position: 3,
        kind: "file",
        name: "mockup.png",
        url: null,
        mime: "image/png",
        media: "image",
        size: 0,
        hasText: false,
        byteSize: 4096,
        contentPath: "/api/swarms/s/plan-sources/src-4/content",
      },
    ],
  }));
  assert.equal(html.match(/class="swarm-source"/g)?.length, 4, "one pill per source");
  assert.equal(html.match(/>File: </g)?.length, 3);
  assert.match(html, /hub\.css/);
  assert.match(html, /hub\.js/);
  assert.match(html, /index\.html/);
  assert.match(html, />Image: </);
  assert.match(html, /title="mockup\.png, 4 KB"/, "the image's size is on hover");
  assert.match(html, /href="\/api\/swarms\/s\/plan-sources\/src-4\/content"/, "an image opens its content");
  assert.equal(html.match(/<a /g)?.length, 4, "every pill opens something");
  assert.doesNotMatch(html, /characters|12,463|8,402|3,104/);
});

test("the outline lists every node, including the ones the tree folded", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }),
  );
  assert.match(html, /Line item totals/);
  assert.equal(html.match(/class="swarm-row"/g)?.length, 4);
  // Indent and child arrows preserve the shape of the tree.
  assert.match(html, /padding-left:36px/);
  assert.match(html, /padding-left:60px/);
  assert.equal(html.match(/class="swarm-row-arrow"/g)?.length, 3);
  assertNoDashes(html, "the outline");
});

test("yellow survives the switch between the two views, and the status does not change", () => {
  const tree = renderToStaticMarkup(
    createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  const outline = renderToStaticMarkup(
    createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }),
  );
  for (const html of [tree, outline]) {
    assert.match(html, /data-attention/);
    assert.match(html, /Still running/);
    // Attention does not replace the status. The leaf has an agent on
    // it, so it stays working. The plan above it does not, so it is pending.
    assert.match(html, /working/);
    assert.match(html, /pending/);
  }
  // The long run warning brings the elapsed time with it, in both.
  assert.match(tree, /Still running 1h 0m/);
  assert.match(outline, /Still running 1h 0m/);
});

test("a task waiting on a sandbox says pending, not that it is still running", () => {
  const waiting = buildSwarmModel(tasks(), { now: 60 * 60 * 1000, runningTaskIds: new Set() });
  const tree = renderToStaticMarkup(
    createElement(SwarmTree, { model: waiting, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  const task = tasks().find((row) => row.id === "slow")!;
  const drawer = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, { task, node: waiting.byId.get("slow")!, onClose: () => {} }),
  );
  assert.match(tree, /pending/);
  assert.doesNotMatch(tree, /Still running/);
  assert.match(drawer, /pending/);
  assert.match(drawer, /Waiting for an agent to start/);
  assert.doesNotMatch(drawer, /Still running|has been running/);
});

test("both views print the same completion for the same node", () => {
  const tree = renderToStaticMarkup(
    createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  const outline = renderToStaticMarkup(
    createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }),
  );
  // Root: one of two leaves done, evenly weighted.
  assert.equal(model.root.completion, 0.5);
  assert.match(tree, /aria-label="50% done"/);
  assert.match(outline, /aria-label="50% done"/);
  assert.match(outline, />50%</);
});

test("a report is markdown with raw HTML off, and a title is text", () => {
  const nasty = "<img src=x onerror=alert(1)>";
  const task = {
    ...tasks()[3]!,
    title: nasty,
    description: nasty,
    report: `# Heading\n\n${nasty}\n\n[link](https://example.com)`,
    acceptanceCriteria: [nasty],
    flags: { blockedBy: "t-1", attempts: 2 },
    commits: [{ sha: "abc1234def", message: nasty, at: "2026-01-01T00:00:00.000Z" }],
  };
  const html = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task,
      node: model.byId.get("slow")!,
      onClose: () => {},
      onMarkDone: () => {},
    }),
  );
  /*
   * Nothing an agent wrote became a tag. The characters are still
   * there, escaped, which is the point: the payload is readable and
   * inert. Asserting the absence of the string "onerror" would pass
   * for the wrong reason the day somebody dropped the text instead of
   * escaping it.
   */
  assert.ok(!html.includes("<img"));
  assert.ok(!/<\/?(img|script|iframe)\b/i.test(html));
  const escaped = html.match(/&lt;img src=x onerror=alert\(1\)&gt;/g) ?? [];
  // Title, description, one criterion, the commit message, and the
  // report body, each carrying it as text.
  assert.ok(escaped.length >= 5, `escaped ${escaped.length} times`);
  // The markdown around it still renders.
  assert.match(html, /<h1>Heading<\/h1>/);
  assert.match(html, /<a href="https:\/\/example.com"/);
  assert.match(html, /Spend estimate/);
  assert.match(html, /\$0\.70/);
  assertNoDashes(html, "the drawer");
});

test("the drawer offers marking a leaf done, and never a plan node", () => {
  const leafHtml = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: tasks()[3]!,
      node: model.byId.get("slow")!,
      onClose: () => {},
      onMarkDone: () => {},
    }),
  );
  assert.match(leafHtml, /Mark done<\/button>/);
  assert.ok(!/disabled=""[^>]*>Mark done/.test(leafHtml));

  const planHtml = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: tasks()[0]!,
      node: model.byId.get("root")!,
      onClose: () => {},
      onMarkDone: () => {},
    }),
  );
  assert.doesNotMatch(planHtml, /Mark done<\/button>/);

  // A working task still shows its activity without introducing a dead control.
  const unwired = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: tasks()[3]!,
      node: model.byId.get("slow")!,
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(unwired, /Mark done<\/button>/);
  assert.match(unwired, /The worker is running\. Open Worker logs to follow its progress\./);
});

test("the drawer says what finishing a leaf by hand does to the agent on it", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: tasks()[3]!,
      node: model.byId.get("slow")!,
      onClose: () => {},
      onMarkDone: () => {},
    }),
  );
  // The route stops the run, so the drawer says so before the click
  // rather than leaving a person to notice their agent went quiet.
  assert.match(html, /Marking this done stops its worker and counts it as finished/);
});

test("the working task drawer shows inline output without a duplicate action", () => {
  const task = { ...tasks()[3]!, assignedRunId: "worker-run" };
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task,
    node: model.byId.get("slow")!,
    onClose: () => {},
    onMarkDone: () => {},
    onRetry: () => {},
    onEdit: () => {},
    onCancel: () => {},
  }));

  assert.ok(html.indexOf("Current activity") < html.indexOf('<span class="label">Worker logs</span>'));
  assert.doesNotMatch(html, /View worker output/);
  assert.match(html, /Actions and description/);
  assert.match(html, /Worker logs/);
  assert.match(html, /The agent has been running past the warning threshold\. Check worker logs to verify\./);
  assert.doesNotMatch(html, /Open full output/);
  assert.match(html, /<details class="feature-more-actions"><summary>More actions<\/summary>/);
  assert.equal(html.match(/Spend estimate/g)?.length, 1);
  assert.match(html, /class="swarm-node-cost-line"/);
  assert.doesNotMatch(html, /swarm-tiers/);
});

test("a retry refusal is visible inside the open task drawer", () => {
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: tasks()[3]!,
    node: model.byId.get("slow")!,
    onClose: () => {},
    onRetry: () => {},
    actionError: "This swarm has finished. Reopen it before changing which work is active.",
  }));
  assert.match(html, /<p class="error-box" role="alert">This swarm has finished/);
});

test("the mode toggle is two segments, for everyone", () => {
  const on = renderToStaticMarkup(createElement(BoardModeToggle, { mode: "pipeline", locked: false, onSelect: () => {} }));
  assert.match(on, /Pipeline/);
  assert.match(on, /Swarms/);
  // Pipeline is the one marked, because it is where everybody starts.
  assert.match(on, /data-on=""[^>]*>Pipeline|Pipeline/);
  assert.match(on, /aria-current="page"/);
  assert.doesNotMatch(on, /data-locked/);
  assertNoDashes(on, "the toggle");
});

test("a plan without swarms still shows the segment, with a lock", () => {
  const locked = renderToStaticMarkup(
    createElement(BoardModeToggle, {
      mode: "pipeline",
      locked: true,
      onSelect: () => {},
      hrefFor: (mode) => `/?mode=${mode}`,
    }),
  );
  assert.match(locked, /href="\/\?mode=swarms"/, "it still opens the Swarms page, which says why");
  assert.match(locked, /data-locked/);
  assert.match(locked, /Not on this plan/);
});

test("the pages behind the Swarms tab", () => {
  const subscribe = renderToStaticMarkup(createElement(SwarmSubscribe, { canUpgrade: true }));
  assert.match(subscribe, /only available on paid plans\./);
  assert.match(subscribe, />Subscribe</);
  const member = renderToStaticMarkup(createElement(SwarmSubscribe, { canUpgrade: false }));
  assert.doesNotMatch(member, />Subscribe</);
  assert.match(member, /Ask an owner or admin to subscribe/);

  const waitlist = renderToStaticMarkup(createElement(SwarmWaitlist, { state: "idle", onJoin: () => {} }));
  assert.match(waitlist, /Join waitlist/);
  assert.match(waitlist, /href="https:\/\/usebento.ai\/download"/);
  assert.match(waitlist, /updating access daily/);
  const joined = renderToStaticMarkup(createElement(SwarmWaitlist, { state: "joined", onJoin: () => {} }));
  assert.match(joined, /You(&#x27;|')re on the waitlist\. You can still run Bento swarms locally\./);
  const already = renderToStaticMarkup(createElement(SwarmWaitlist, { state: "already", onJoin: () => {} }));
  assert.match(already, /already on the waitlist/);
  assert.match(already, /Join waitlist/, "the button stays, so asking again gets an answer");

  const unavailable = renderToStaticMarkup(createElement(SwarmUnavailable, { onRetry: () => {} }));
  assert.match(unavailable, /Try again/);
  for (const html of [subscribe, member, waitlist, joined, already, unavailable]) assertNoDashes(html, "a swarm gate page");
});

const NOW = Date.parse("2026-09-04T12:00:00.000Z");

/*
 * The hosted page renders the out of compute banner, which reads
 * sessionStorage in a state initialiser: a browser always has one and
 * node does not. Stubbed rather than worked around, so the assertion
 * below is about the page and not about the environment.
 */
(globalThis as unknown as { sessionStorage: unknown }).sessionStorage ??= {
  getItem: () => null,
  setItem: () => {},
};

test("a pull request the console would not link to is drawn without a link", () => {
  /**
   * `swarm_pull_requests.url` is written on a path agents are on, and
   * an href is not inert: a `javascript:` address in one runs on the
   * console's origin with the session that is open. `client.ts` nulls
   * anything that is not http or https, and this is the other half of
   * that: the chip has to still draw, because a pull request nobody
   * can see is worse than one nobody can click.
   */
  const detail = seedSwarms("p1", NOW).find((entry) => entry.swarm.id === "sw-api")!;
  const withRefused = {
    ...detail,
    pullRequests: [
      { id: "pr-good", repoUrl: "github.com/acme/app", number: 12, url: "https://github.com/acme/app/pull/12", headSha: null },
      { id: "pr-bad", repoUrl: "github.com/acme/api", number: 13, url: null, headSha: null },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(SwarmPage, {
      detail: withRefused,
      model: buildSwarmModel(withRefused.tasks, { now: NOW }),
      view: "tree",
      onView: () => {},
      selectedId: null,
      onSelect: () => {},
      onToggleNode: () => {},
      surfaces: modeSurfaces("multi"),
      actions: {
        onPause: () => {},
        onResume: () => {},
        onStop: () => {},
        onReopen: () => {},
        onDelete: () => {},
        onArchive: () => {},
        onRestore: () => {},
        onWorkers: () => {},
        onSettings: () => {},
        onAnswer: () => {},
      },
    }),
  );

  assert.match(html, /href="https:\/\/github\.com\/acme\/app\/pull\/12"/, "the real one is a link");
  const card = html.split('class="swarm-card swarm-pr-card"')[1]?.split("</section>")[0] ?? "";
  assert.match(card, /acme\/api <span class="swarm-pr-number">#13<\/span>/, "the refused one is still shown");
  assert.match(card, /<span class="swarm-pr-name" title="This pull request&#x27;s address is not a web link/, "as text, saying why");
  assert.equal(card.includes("javascript:"), false, "and nothing that is not an address reached an href");
  // One anchor in the card, not two: the refused title is a span, and
  // with two pull requests there is no single Open on GitHub link.
  assert.equal((card.match(/<a /g) ?? []).length, 1);
  assert.match(card, />Pull requests</);
  assert.doesNotMatch(card, /Checks|Review|commits/, "no row the swarm detail has no data for");
});

test("a node draws the commits and the history the drawer was given, not the plan's", () => {
  /**
   * The commits come from git, through the node route, because landing
   * rebases a worker's branch and every sha changes: a list carried on
   * the plan row would name commits no branch has. The history is what
   * makes a resolver visible at all, since a conflict puts a second
   * agent on a leaf and nothing else on the node says so.
   */
  const model = buildSwarmModel(tasks(), { now: NOW });
  const task = tasks().find((row) => row.id === "slow")!;
  const html = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task,
      node: model.byId.get("slow")!,
      detail: {
        taskId: "slow",
        commits: [
          { sha: "9f2c1abdeadbeef", message: "Refund the last capture", at: "2026-01-01T00:00:00.000Z", repository: "api" },
        ],
        events: [
          {
            id: "ev-1",
            kind: "assigned",
            at: "2026-01-01T00:00:00.000Z",
            fromStatus: "open",
            toStatus: "assigned",
            runId: null,
            detail: null,
          },
          {
            id: "ev-2",
            kind: "attention_raised",
            at: "2026-01-01T01:00:00.000Z",
            fromStatus: null,
            toStatus: null,
            runId: "11112222-3333-4444-5555-666677778888",
            detail: { conflict: "shared.txt: both modified\nsecond line", resolver: "started" },
          },
        ],
      },
      onClose: () => {},
    }),
  );

  assert.match(html, /9f2c1ab/, "the sha, shortened");
  assert.match(html, /Refund the last capture/);
  assert.match(html, /Worker started/);
  assert.match(html, /Resolver started/, "the resolver run reads as one, not as an enum");
  assert.match(html, /run 11112222/, "and names the run it served, so the transcript can be found");
  assert.match(html, /shared\.txt: both modified/);
  assert.doesNotMatch(html, /second line/, "one line of git's output, not all of it");
  assert.equal(html.match(/class="swarm-event-day"/g)?.length, 1, "a shared date is shown once");
  assert.equal(html.match(/class="swarm-event-main"/g)?.length, 2);
  assert.match(html, /<time dateTime="2026-01-01T01:00:00.000Z"/);
});

test("a node with nothing committed says so rather than saying nothing was pushed", () => {
  const model = buildSwarmModel(tasks(), { now: NOW });
  const task = tasks().find((row) => row.id === "slow")!;
  const html = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task,
      node: model.byId.get("slow")!,
      detail: { taskId: "slow", commits: [], events: [] },
      onClose: () => {},
    }),
  );
  assert.match(html, /No commits carry this task&#x27;s trailer yet/);
});

test("a failed worker card offers fix forward and shows earlier attempts", () => {
  const failed = { ...tasks().find((row) => row.id === "slow")!, status: "failed" as const,
    flags: { rejection: "The load test is missing." } };
  const model = buildSwarmModel([failed], { now: NOW });
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: failed,
    node: model.byId.get("slow")!,
    detail: { taskId: "slow", commits: [], events: [], runs: [
      { id: "run-new", status: "failed", queuedAt: "2026-01-02T00:00:00.000Z", startedAt: null, endedAt: null, error: "stopped" },
      { id: "run-old", status: "succeeded", queuedAt: "2026-01-01T00:00:00.000Z", startedAt: null, endedAt: null, error: null },
    ] },
    onClose: () => {},
    onFixForward: () => {},
    onOpenRun: () => {},
  }));
  assert.match(html, /Fix forward/);
  assert.match(html, /Worker attempts/);
  assert.match(html, /Attempt 2/);
  assert.match(html, /Attempt 1/);
  assert.equal((html.match(/View output/g) ?? []).length, 2);
});

test("a worker attempt names its sandbox provider to a beta tester only", () => {
  const failed = { ...tasks().find((row) => row.id === "slow")!, status: "failed" as const };
  const model = buildSwarmModel([failed], { now: NOW });
  const drawer = (enabled: boolean) =>
    renderToStaticMarkup(
      createElement(BetaTestersScope, {
        enabled,
        children: createElement(SwarmNodeDrawer, {
          task: failed,
          node: model.byId.get("slow")!,
          detail: { taskId: "slow", commits: [], events: [], runs: [
            { id: "run-new", status: "failed", queuedAt: "2026-01-02T00:00:00.000Z", startedAt: null, endedAt: null, error: "stopped", sandboxProvider: "modal" },
            { id: "run-mid", status: "failed", queuedAt: "2026-01-01T12:00:00.000Z", startedAt: null, endedAt: null, error: null, sandboxProvider: "sprite" },
            { id: "run-old", status: "succeeded", queuedAt: "2026-01-01T00:00:00.000Z", startedAt: null, endedAt: null, error: null, sandboxProvider: null },
          ] },
          onClose: () => {},
        }),
      }),
    );
  const tester = drawer(true);
  assert.equal((tester.match(/<span class="muted">Modal<\/span>/g) ?? []).length, 1);
  assert.equal((tester.match(/<span class="muted">Fly sprite<\/span>/g) ?? []).length, 1);
  assertNoDashes(tester, "the attempts list");
  const everyoneElse = drawer(false);
  assert.doesNotMatch(everyoneElse, /Fly sprite|>Modal</);
  assert.match(everyoneElse, /Attempt 3/);
});

test("a merge queue failure keeps its worker report and offers to retry landing", () => {
  const failed = { ...tasks().find((row) => row.id === "slow")!, status: "failed" as const, canRetryLanding: true,
    flags: { landingError: "fatal: checkout is on a detached HEAD" }, report: "Worker completed the feature." };
  const model = buildSwarmModel([failed], { now: NOW });
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: failed, node: model.byId.get("slow")!, onClose: () => {},
    onRetryLanding: () => {}, onRetry: () => {}, onFixForward: () => {},
    transcript: createElement("p", null, "Recorded agent output"),
  }));
  assert.match(html, /The merge queue could not merge this branch\. See Worker logs for details\./);
  assert.match(html, /Retry merge queue/);
  assert.match(html, /Worker completed the feature/);
  assert.match(html, /Recorded agent output/);
  assert.match(html, /Technical details/);
  assert.doesNotMatch(html, /Retry worker|Fix forward/);
  assert.doesNotMatch(html, /This swarm worker failed/);
});

test("any failed leaf leads with starting the task over, and keeps the other ways back", () => {
  const landing = { ...tasks().find((row) => row.id === "slow")!, status: "failed" as const, canRetryLanding: true,
    flags: { landingError: "the swarm or worker sandbox is unavailable" } };
  const landingModel = buildSwarmModel([landing], { now: NOW });
  const landingHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: landing, node: landingModel.byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetryLanding: () => {}, onRetry: () => {}, onFixForward: () => {},
  }));
  assert.match(landingHtml, /class="btn btn-primary"[^>]*>Retry task</, "a merge queue failure is retried as a new attempt");
  assert.match(landingHtml, /Retry merge queue/, "landing the same branch again is still there");

  const worker = { ...tasks().find((row) => row.id === "slow")!, status: "failed" as const, flags: {} };
  const workerModel = buildSwarmModel([worker], { now: NOW });
  const workerHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: worker, node: workerModel.byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetry: () => {}, onFixForward: () => {},
  }));
  assert.match(workerHtml, /class="btn btn-primary"[^>]*>Retry task</);
  assert.match(workerHtml, /Fix forward/);
  assert.match(workerHtml, /Retry in the same sandbox/);
});

test("a finished leaf stuck waiting on the merge queue reads as such, and can still be started over", () => {
  // Production's shape: accepted, still "working" on the row, its landing
  // failed. It used to read "pending" with only a merge queue retry.
  const stuck = { ...tasks().find((row) => row.id === "slow")!, status: "working" as const, assignedRunId: null,
    canRetryLanding: true, flags: { accepted: true, landingError: "the swarm or worker sandbox is unavailable" } };
  const stuckModel = buildSwarmModel([stuck], { now: NOW, runningTaskIds: new Set() });
  const stuckHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: stuck, node: stuckModel.byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetryLanding: () => {}, onRetry: () => {},
  }));
  assert.match(stuckHtml, /merge failed/);
  assert.doesNotMatch(stuckHtml, /pending/);
  assert.match(stuckHtml, /Retry merge queue/);
  assert.match(stuckHtml, />Retry task</, "starting over is there whatever the leaf is stuck in");

  const waiting = { ...stuck, canRetryLanding: false, flags: { accepted: true } };
  const waitingModel = buildSwarmModel([waiting], { now: NOW, runningTaskIds: new Set() });
  const waitingHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: waiting, node: waitingModel.byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetry: () => {},
  }));
  assert.match(waitingHtml, /waiting to merge/);
  assert.match(waitingHtml, /Waiting to merge\./);
  assert.doesNotMatch(waitingHtml, /Waiting for an agent to start/);
  assert.match(waitingHtml, />Retry task</);
});

test("a failed plan drawer calls the recoverable parent stalled", () => {
  const plan = { ...tasks().find((row) => row.nodeType === "plan")!, status: "failed" as const, attention: "failed" as const };
  const model = buildSwarmModel([plan], { now: NOW });
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: plan, node: model.byId.get(plan.id)!, onClose: () => {},
  }));
  assert.match(html, /stalled/);
  assert.doesNotMatch(html, /Swarm worker failed/);
});

test("a worker drawer shows read-only output", () => {
  const model = buildSwarmModel(tasks(), { now: NOW });
  const working = tasks().find((row) => row.id === "slow")!;
  const live = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: working,
      node: model.byId.get("slow")!,
      onClose: () => {},
      transcript: createElement("p", null, "Recorded agent output"),
    }),
  );
  assert.match(live, /Worker logs/);
  assert.match(live, /Recorded agent output/);
  assert.doesNotMatch(live, /Queue a message/);
});

test("a worker with a run has a dedicated output tab", () => {
  const model = buildSwarmModel(tasks(), { now: NOW });
  const task = { ...tasks().find((row) => row.id === "slow")!, assignedRunId: "run-worker" };
  const detail = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task, node: model.byId.get("slow")!, onClose: () => {},
    transcript: createElement("p", null, "Recorded agent output"),
  }));
  assert.match(detail, /Worker logs/);
  assert.match(detail, /Recorded agent output/);
  assert.match(detail, /role="tabpanel"/);
  assert.doesNotMatch(detail, /Open full output/);

  const output = renderToStaticMarkup(createElement(SwarmWorkerOutputDrawer, {
    client: {} as BentoClient, runId: "run-worker", taskTitle: task.title, onClose: () => {},
  }));
  assert.match(output, /swarm-output-drawer/);
  assert.match(output, /Worker logs/);
  assert.doesNotMatch(output, /Message the planner|<textarea/);
});

test("the planner conversation has guidance input and worker output stays read-only", () => {
  const client = {} as BentoClient;
  const output = renderToStaticMarkup(createElement(SwarmRunOutput, { client, runId: "run-1", agentName: "Worker agent" }));
  assert.doesNotMatch(output, /Message the planner/);

  const planner = renderToStaticMarkup(createElement(SwarmRunOutputDrawer, {
    client,
    api: { listPlannerMessages: async () => [], messagePlanner: async () => { throw new Error("unused"); } },
    swarmId: "sw-1",
    swarmStatus: "planning",
    runId: "run-1",
    runStatus: "failed",
    agentName: "Planner agent",
    onMessageSent: () => {},
    onClose: () => {},
  }));
  assert.match(planner, /Message the planner/);
  assert.match(planner, /Your message starts another planner turn/);
  assert.match(planner, /<textarea[^>]*maxLength="20000"/);

  const activePlanner = renderToStaticMarkup(createElement(SwarmRunOutputDrawer, {
    client,
    api: { listPlannerMessages: async () => [], messagePlanner: async () => { throw new Error("unused"); } },
    swarmId: "sw-1", swarmStatus: "planning", runId: "run-2", runStatus: "running",
    agentName: "Planner agent", onMessageSent: () => {}, onStop: () => {}, onClose: () => {},
  }));
  assert.match(activePlanner, /aria-label="Stop the agent"/, "Stop sits beside the field while the planner works, as on a card");
  assert.match(activePlanner, /class="composer"/, "the card conversation's one-line composer");
  assert.doesNotMatch(planner, /aria-label="Stop the agent"/, "a finished planner has no running turn to stop");
});

test("planner guidance stays inline with replies across runs, not in an earlier-guidance dropdown", () => {
  const message = (id: string, runId: string | null, text: string, status: SwarmPlannerMessage["status"] = "delivered"): SwarmPlannerMessage => ({
    id, runId, text, status, taskId: null, source: "person", createdAt: "2026-09-04T12:00:00.000Z",
  });
  const earlier = message("m1", "run-1", "Keep the existing API.");
  const current = { ...message("m2", "run-2", "Focus on the checkout."), createdAt: "2026-09-04T12:05:00.000Z" };
  const queued = { ...message("m3", "run-2", "Cover refunds too.", "queued"), createdAt: "2026-09-04T12:06:00.000Z" };
  const html = renderToStaticMarkup(createElement(SwarmRunOutput, {
    client: {} as BentoClient, runId: "run-2", agentName: "Planner agent",
    plannerMessages: [earlier, current, queued],
  }));
  assert.doesNotMatch(html, /Earlier guidance|<details/);
  assert.ok(html.indexOf(earlier.text) < html.indexOf(current.text));
  assert.ok(html.indexOf(current.text) < html.indexOf(queued.text));
  assert.equal(html.split(queued.text).length - 1, 1, "a queued message bound to this run appears only once");

  const conversation = renderToStaticMarkup(createElement("div", null,
    createElement(RunConversationRows, {
      runId: "run-1", agentName: "Planner agent", messages: [earlier],
      events: [{ type: "message", role: "assistant", text: "I will preserve the API." }],
    }),
    createElement(RunConversationRows, {
      runId: "run-2", agentName: "Planner agent", messages: [current],
      events: [
        { type: "message", role: "assistant", text: "The initial plan is ready.", recordedAt: "2026-09-04T12:04:00.000Z" },
        { type: "message", role: "user", text: current.text, recordedAt: "2026-09-04T12:05:01.000Z" },
        { type: "message", role: "assistant", text: "I will update the checkout plan.", recordedAt: "2026-09-04T12:06:00.000Z" },
      ],
    }),
  ));
  const ordered = [earlier.text, "I will preserve the API.", "The initial plan is ready.", current.text, "I will update the checkout plan."];
  for (let i = 1; i < ordered.length; i++) assert.ok(conversation.indexOf(ordered[i - 1]!) < conversation.indexOf(ordered[i]!));
  assert.equal(conversation.split(current.text).length - 1, 1, "a live turn's echoed guidance keeps its place, without a duplicate");
});

test("earlier planner runs share one loading line and one failure line", () => {
  const runs = [1, 2, 3, 4, 5].map((index) => ({
    id: `run-${index}`,
    queuedAt: `2026-09-04T12:0${index}:00.000Z`,
    endedAt: `2026-09-04T12:0${index}:30.000Z`,
  }));
  const html = renderToStaticMarkup(createElement(SwarmRunOutput, {
    client: {} as BentoClient,
    runId: "run-now",
    agentName: "Staff Engineer",
    plannerRuns: runs,
  }));
  assert.equal(html.split("Loading earlier planner output...").length - 1, 1);
  assert.doesNotMatch(html, /Could not load earlier planner output/);

  const failed = renderToStaticMarkup(createElement(EarlierPlannerNotice, { pending: false, failed: true, onRetry: () => {} }));
  assert.equal(failed.split("Could not load earlier planner output.").length - 1, 1);
  assert.match(failed, /Try again/);
  assert.doesNotMatch(failed, /[\u2013\u2014]/);

  // One run still reading does not hide a run that already failed, and
  // neither sentence is repeated.
  const waiting = renderToStaticMarkup(createElement(EarlierPlannerNotice, { pending: true, failed: true, onRetry: () => {} }));
  assert.equal(waiting.split("Loading earlier planner output...").length - 1, 1);
  assert.equal(waiting.split("Could not load earlier planner output.").length - 1, 1);
  assert.match(waiting, /Try again/);
});

test("a checkout failure offers retry and keeps its error in technical details", () => {
  const planner = renderToStaticMarkup(createElement(SwarmRunOutputDrawer, {
    client: {} as BentoClient,
    api: { listPlannerMessages: async () => [], messagePlanner: async () => { throw new Error("unused"); } },
    swarmId: "sw-1", swarmStatus: "planning", runId: "run-1", runStatus: "failed",
    runError: "sandbox provisioning failed: fatal: not a git repository",
    agentName: "Planner agent", onMessageSent: () => {}, onRetry: () => {}, canRetry: true, onClose: () => {},
  }));
  assert.match(planner, /Repository checkout could not be prepared/);
  assert.match(planner, /Retry planner/);
  assert.match(planner, /Technical details/);
  assert.doesNotMatch(planner, /Message the planner|<textarea/);
});

test("a drawer with no handler for messages draws no composer at all", () => {
  const model = buildSwarmModel(tasks(), { now: NOW });
  const task = tasks().find((row) => row.id === "slow")!;
  const html = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, { task, node: model.byId.get("slow")!, onClose: () => {} }),
  );
  assert.doesNotMatch(html, /Queue a message/);
});

const AGENTS = [
  { id: "agent-planner", name: "Swarm Planner", cli: "claude-code", model: "opus" },
  { id: "agent-worker", name: "Swarm Worker", cli: "codex", model: "gpt-5" },
];

test("the run settings open on the defaults, grouped and explained", () => {
  const html = renderToStaticMarkup(
    createElement(SwarmRunSettingsFields, {
      draft: DEFAULT_RUN_SETTINGS,
      onChange: () => {},
      agents: AGENTS,
      deliverable: "code",
      onDeliverable: () => {},
    }),
  );
  assert.match(html, /What it produces/);
  assert.match(html, /aria-pressed="true"[^>]*>Code change/);
  assert.match(html, /Final check/);
  // No judge is the default, and it says so rather than naming nobody.
  assert.match(html, /<option value="" selected="">None<\/option>/);
  assert.match(html, /<option value="1" selected="">The planner writes the whole plan/);
  assert.match(html, /Optional\. Added to every prompt/);
  assert.doesNotMatch(html, /[\u2013\u2014]/, "no dash reaches a reader");
  assert.doesNotMatch(html, /[Tt]emplate/, "and nothing asks for a template");
});

test("a new swarm starts with the workers the server would pick", () => {
  assert.equal(modeSurfaces("local").defaultSwarmWorkers, 2);
  assert.equal(modeSurfaces("multi").defaultSwarmWorkers, 4);
});

test("the settings summary says what a person changed", () => {
  assert.equal(
    runSettingsSummary({ ...DEFAULT_RUN_SETTINGS, judgeProfileId: "agent-worker" }, AGENTS, "document"),
    "Writes a document, final check by Swarm Worker, one planner.",
  );
  assert.equal(
    runSettingsSummary({ ...DEFAULT_RUN_SETTINGS, completionCommand: "pnpm test", maxPlanDepth: 2 }, AGENTS),
    "Final check runs pnpm test, sub planners allowed.",
  );
});

test("a swarm's settings open on what it is set to now, and round trip unchanged", () => {
  const seeded = seedSwarms("p1", NOW).find((entry) => entry.swarm.id === "sw-checkout")!;
  const settings = { ...seeded.swarm.settings, judgeProfileId: "agent-worker", completionCommand: "pnpm test" };
  const draft = draftFrom(settings);
  const html = renderToStaticMarkup(
    createElement(SwarmRunSettingsFields, { draft, onChange: () => {}, agents: AGENTS }),
  );
  assert.match(html, /value="pnpm test"/);
  assert.match(html, /<option value="agent-worker" selected="">Swarm Worker/);
  assert.doesNotMatch(html, /What it produces/, "fixed once the swarm exists");
  // A round trip through the form is the same settings, so Save with
  // nothing touched sends nothing.
  assert.deepEqual(settingsFrom(draft), {
    judgeProfileId: "agent-worker",
    completionCommand: "pnpm test",
    maxPlanDepth: 1,
    plannerInstructions: null,
    workerInstructions: null,
  });
  assert.equal(settingsFrom({ ...draft, completionCommand: "   " }).completionCommand, null, "blank is none");
});

function pageHtml(mode: "local" | "multi", status?: SwarmStatus, options: {
  plannerStatus?: SwarmPlannerRun["status"];
  approveAllLeaves?: boolean;
  /** Anything else on the detail, applied last. */
  extra?: (detail: SwarmDetail) => Partial<SwarmDetail>;
} = {}) {
  const seeded = seedSwarms("p1", NOW).find((entry) => entry.swarm.id === "sw-checkout")!;
  const base: SwarmDetail = {
    ...seeded,
    agentTimeMs: 7_260_000,
    ...(status ? { swarm: { ...seeded.swarm, status } } : {}),
    ...(options.approveAllLeaves ? { tasks: seeded.tasks.map((task) => task.nodeType === "leaf" && task.status === "open" ? { ...task, status: "assigned" as const } : task) } : {}),
  };
  const detail = {
    ...base,
    ...(options.extra ? options.extra(base) : {}),
    ...(options.plannerStatus ? { plannerRun: {
      id: "planner-1", status: options.plannerStatus, error: null, agent: null,
      queuedAt: new Date(NOW).toISOString(), startedAt: null, endedAt: null,
    } } : {}),
  };
  return renderToStaticMarkup(
    createElement(SwarmPage, {
      detail,
      model: buildSwarmModel(detail.tasks, { now: NOW }),
      view: "tree",
      onView: () => {},
      selectedId: null,
      onSelect: () => {},
      onToggleNode: () => {},
      surfaces: modeSurfaces(mode),
      actions: {
        onPause: () => {},
        onResume: () => {},
        onStop: () => {},
        onPublish: () => {},
        onReopen: () => {},
        onDelete: () => {},
        onArchive: () => {},
        onRestore: () => {},
        onWorkers: () => {},
        onSettings: () => {},
        onAnswer: () => {},
      },
    }),
  );
}

test("the title row carries the badge, branch and controls, and the figures sit under it", () => {
  const html = pageHtml("multi");
  assert.match(html, /<h1 class="swarm-name"[^>]*>Checkout rewrite<\/h1>/);
  assert.doesNotMatch(html, /class="ring-label"/, "no completion ring in the title");
  assert.match(html, /class="status swarm-badge" data-tone="running"><span class="dot" data-state="running"><\/span>Running<\/span>/);
  assert.match(html, /class="swarm-branch-name">bento\/sw-checkout</);
  assert.match(html, /aria-label="Copy branch name"/);
  assert.match(html, /Agent time<\/span><span class="swarm-stat-value">2h 1m</);
  assert.doesNotMatch(html, /Swarm workspace|Since this swarm started/);
  assert.match(html, /Tasks<\/span><span class="swarm-stat-value">4<span class="swarm-stat-of"> \/ 11<\/span>/);
  assert.match(html, /Swarm Planner/, "the agents are named");
  assert.match(html, /Judge: none/);
  // Settings and Actions first, the primary action last.
  assert.ok(html.indexOf(">Settings</button>") < html.indexOf(">Approve plan</button>"));
  assert.match(html, />Approve plan<\/button>/);
  assert.match(html, /approve the plan to start ready workers/);
  assert.match(html, />Stop swarm<\/button>/);
  assert.match(html, />Delete swarm<\/button>/);
  assert.match(html, />Open pull request<\/button>/, "a swarm still working offers pull requests once a task landed");
  assert.match(html, /Not opened yet/);
  assert.match(html, /keep that work on GitHub if the swarm&#x27;s sandbox is deleted/);
  assert.match(html, /aria-label="One more worker"/);
  assert.match(html, /aria-label="One fewer worker"/);
  assertNoDashes(html, "the swarm header");
});

test("a finished swarm offers one pull request or one per task, and a failed one says how long its sandbox is kept", () => {
  const done = pageHtml("multi", "done");
  assert.match(done, />Open pull request<\/button>/);
  assert.match(done, />Open one per task<\/button>/);
  assert.match(done, /Every branch is on GitHub/);
  assertNoDashes(done, "the publish choice");

  const updated = (detail: SwarmDetail) => ({ ...detail.swarm, updatedAt: new Date(NOW).toISOString() });
  const failed = pageHtml("multi", "failed", { extra: (detail) => ({ swarm: updated(detail) }) });
  assert.match(failed, />Open pull request<\/button>/, "a failed swarm's landed work can still be published");
  assert.match(failed, /sandbox is kept until about/);
  assertNoDashes(failed, "the failed swarm header");

  const published = pageHtml("multi", "failed", {
    extra: (detail) => ({
      swarm: updated(detail),
      pullRequests: [{ id: "p", repoUrl: "r", number: 1, url: null, headSha: null }],
    }),
  });
  assert.match(published, /pull request is open, so Bento releases its sandbox/, "publishing releases a failed swarm's sandbox");
  assert.doesNotMatch(published, /sandbox is kept until about/);
  assertNoDashes(published, "the published failed swarm header");
});

test("pull requests are offered once anything landed, and a stack is offered the tasks landed since", () => {
  const detail: SwarmDetail = seedSwarms("p1", NOW).find((entry) => entry.swarm.id === "sw-checkout")!;
  const landed = (task: SwarmDetail["tasks"][number], flags: Record<string, unknown>) => ({ ...task, flags: { ...task.flags, ...flags } });
  const none = { ...detail, landings: [], landingSummary: { total: 0, committed: 0 }, pullRequests: [] };
  assert.equal(publishOffer(none), null, "nothing committed, nothing to offer");

  const some = { ...detail, landingSummary: { total: 3, committed: 2 }, pullRequests: [] };
  assert.equal(publishOffer(some)?.stackOnly, false);
  assert.match(publishOffer(some)?.words ?? "", /2 tasks are committed/);

  assert.equal(publishOffer({ ...some, pullRequests: [{ id: "p", repoUrl: "r", number: 1, url: null, headSha: null }] }), null,
    "a combined pull request follows the branch by itself");

  const [a, b] = some.tasks;
  const stacked = { ...some, tasks: [
    landed(a!, { landedHeads: { app: "1" }, pullRequests: { r: { number: 1, url: "https://github.com/a/b/pull/1" } } }),
    landed(b!, { landedHeads: { app: "2" } }),
    ...some.tasks.slice(2),
  ] };
  assert.deepEqual(publishOffer(stacked), { words: "1 task was committed after the stack of pull requests was created.", stackOnly: true });
  const allStacked = { ...stacked, tasks: [stacked.tasks[0]!, landed(b!, { landedHeads: { app: "2" }, pullRequests: { r: { number: 2, url: null } } }), ...some.tasks.slice(2)] };
  assert.equal(publishOffer(allStacked), null);
});

test("stacked pull requests are read off the tasks, with their addresses checked", () => {
  const prs = stackedPullRequests([
    { id: "a", title: "Cart", flags: { pullRequests: { "https://github.com/acme/app": { number: 7, url: "https://github.com/acme/app/pull/7" } } } },
    { id: "b", title: "Totals", flags: { pullRequests: { "https://github.com/acme/app": { number: 8, url: "javascript:alert(1)" } } } },
    { id: "c", title: "Not published", flags: {} },
  ] as unknown as Parameters<typeof stackedPullRequests>[0]);
  assert.deepEqual(prs.map((pr) => [pr.title, pr.number, pr.url]), [
    ["Cart", 7, "https://github.com/acme/app/pull/7"],
    ["Totals", 8, null],
  ]);
});

test("a task being started over says so, and a landing failure is named by its code", () => {
  const base = tasks().find((row) => row.id === "slow")!;
  const restarting = {
    ...base,
    status: "assigned" as const,
    branchName: "swarm/checkout-slow",
    flags: { startingOver: true, pushedHeads: { "https://github.com/acme/app": "abc" } },
  };
  const restartingHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: restarting, node: buildSwarmModel([restarting], { now: NOW }).byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetry: () => {},
  }));
  assert.match(restartingHtml, /Restarting\. The old sandbox is being removed/);
  assert.match(restartingHtml, />On GitHub</);
  assert.doesNotMatch(restartingHtml, />Retry (task|worker)/, "nothing else is offered while it is already happening");

  const failed = { ...base, status: "failed" as const, flags: { landingError: "raw words", landingErrorCode: "wake_failed" } };
  const failedHtml = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: failed, node: buildSwarmModel([failed], { now: NOW }).byId.get("slow")!, onClose: () => {},
    onStartOver: () => {}, onRetryLanding: () => {},
  }));
  assert.match(failedHtml, /The sandbox holding this branch could not be started\./);
  assertNoDashes(failedHtml, "the landing failure");
});

test("disabled worker controls explain the limit on hover", () => {
  const render = (workers: number, max: number, disabledReason?: string) =>
    renderToStaticMarkup(createElement(WorkerStepper, {
      workers, active: 0, max, disabledReason, onChange: () => {},
    }));
  assert.match(render(1, 10), /title="A swarm needs at least one worker\."/);
  assert.match(render(10, 10), /title="Maximum is 10 workers\."/);
  const finished = render(2, 10, "Worker count cannot change after the swarm ends.");
  assert.equal(finished.match(/disabled=""/g)?.length, 2);
  assert.equal(finished.match(/title="Worker count cannot change after the swarm ends\."/g)?.length, 2);
});

test("a failed swarm is called stalled in its title", () => {
  const html = pageHtml("local", "failed");
  assert.match(html, /class="status swarm-badge" data-tone="gated"><span class="dot" data-state="gated"><\/span>Stalled<\/span>/);
});

test("a finished swarm can be archived from its own page", () => {
  const html = pageHtml("multi", "done", { approveAllLeaves: true });
  assert.match(html, />Add follow up<\/button>/);
  assert.match(html, />Archive<\/button>/);
});

test("the swarm workspace shows one spend estimate", () => {
  const html = pageHtml("multi");
  assert.match(html, /Spend estimate<\/span><strong class="spend-figure">\$5\.45<\/strong>/);
  assert.ok(!html.includes("$5.70"), "legacy assumed costs do not reach the displayed estimate");
  assert.match(html, /\$40\.00 budget/);
  assert.ok(!html.includes("Spend by role"));
  assert.ok(!html.includes("More than a quarter"));
});

const NO_SPEND = { measuredUsd: 0, estimatedUsd: 0, assumedUsd: 0, notionalUsd: 0 };

test("the goal hides spend when nothing was reported and no budget was set", () => {
  const html = pageHtml("multi", undefined, {
    extra: (detail) => ({ swarm: { ...detail.swarm, budgetUsd: null, spend: NO_SPEND } }),
  });
  assert.ok(!html.includes("swarm-spend-summary"), "no placeholder dollar when there is nothing to show");
  assert.ok(!html.includes("$0.00"), "and no zero figure standing in for unknown cost");
  assert.ok(html.includes("swarm-worker-control"), "workers stay next to the goal");
});

test("the goal still shows a zero against a budget the swarm set", () => {
  const html = pageHtml("multi", undefined, {
    extra: (detail) => ({ swarm: { ...detail.swarm, budgetUsd: 40, spend: NO_SPEND } }),
  });
  assert.match(html, /Spend estimate<\/span><strong class="spend-figure">\$0\.00<\/strong>/);
  assert.match(html, /\$40\.00 budget/);
});

test("the goal shows reported spend even when the swarm has no budget", () => {
  const html = pageHtml("multi", undefined, {
    extra: (detail) => ({
      swarm: { ...detail.swarm, budgetUsd: null, spend: { measuredUsd: 2.5, estimatedUsd: 0, assumedUsd: 0, notionalUsd: 0 } },
    }),
  });
  assert.match(html, /Spend estimate<\/span><strong class="spend-figure">\$2\.50<\/strong>/);
  assert.match(html, /No budget cap/);
});

test("a worker with no reported cost hides the spend figure", () => {
  const tree = renderToStaticMarkup(
    createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  const outline = renderToStaticMarkup(
    createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }),
  );
  assert.match(tree, /class="swarm-node-cost"[^>]*>\$0\.70</);
  assert.doesNotMatch(tree, /\$0\.00/);
  assert.match(outline, /class="swarm-row-cost"[^>]*>\$0\.70</);
  assert.doesNotMatch(outline, /\$0\.00/);

  const empty = renderToStaticMarkup(
    createElement(SwarmNodeDrawer, {
      task: tasks()[2]!,
      node: model.byId.get("s1")!,
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(empty, /Spend estimate/);
  assert.doesNotMatch(empty, /swarm-node-cost-line/);
});

/**
 * The one action a freshly planned swarm needs.
 *
 * A swarm is created in the planning state and stays there until a
 * person says the plan is worth running. The console offered Start
 * only where it offered Resume, which planning is not, so the header
 * showed Pause and nothing else: the swarm could be paused, stopped
 * and re-planned, and never started. Pause stays beside it, because
 * pausing a planner mid plan is still a thing somebody wants.
 */
test("a finished planner exposes plan approval even when the swarm already says running", () => {
  const html = pageHtml("multi", "planning", { plannerStatus: "succeeded" });
  assert.match(html, />Approve plan<\/button>/);
  assert.doesNotMatch(html, />Pause planner<\/button>/);
  assertNoDashes(html, "the header of a planning swarm");

  assert.match(pageHtml("multi", "running", { plannerStatus: "succeeded" }), />Approve plan<\/button>/);
  assert.match(pageHtml("multi", "running", { plannerStatus: "succeeded" }), />Pause work<\/button>/,
    "pause remains available from Actions while approval is the main action");
  assert.match(pageHtml("multi", "running", { approveAllLeaves: true }), />Pause work<\/button>/);
  const stillPlanning = pageHtml("multi", "planning", { plannerStatus: "running" });
  assert.doesNotMatch(stillPlanning, />Approve plan<\/button>/);
  assert.match(stillPlanning, />Pause planner<\/button>/);
  assert.match(pageHtml("multi", "paused"), />Resume work<\/button>/);
  assert.match(pageHtml("multi", "done"), />Approve plan<\/button>/,
    "an older swarm marked done with an open dependent leaf can continue its saved plan");
  assert.doesNotMatch(pageHtml("multi", "done", { approveAllLeaves: true }), />Approve plan<\/button>/);
});

test("a planner question is a banner with the reply in it", () => {
  const html = pageHtml("multi");
  assert.match(html, /The planner is asking/);
  assert.match(html, /aria-label="Answer the planner"/);
  assert.match(html, />Send<\/button>/);
});

test("the same page in local mode renders no out of compute banner", () => {
  // The banner's own copy, from OutOfCompute, in neither: in local
  // mode because the component is not rendered at all, and in a
  // hosted one because the plan has not answered. The structural
  // assertion is in swarm-plan.test.ts; this is the page around it.
  assert.ok(!pageHtml("local").includes("agent hours for the period"));
  assert.ok(!pageHtml("multi").includes("agent hours for the period"));
});

/* ------------------------------------------------------------------ *
 * The merge queue.
 * ------------------------------------------------------------------ */

function landing(overrides: Partial<SwarmLanding> = {}): SwarmLanding {
  return {
    id: "ld",
    taskId: "t-1",
    branchName: "swarm/checkout-aaaa1111",
    position: 0,
    status: "queued",
    attempt: 0,
    error: null,
    resolverRunId: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
  };
}

function queueHtml(landings: SwarmLanding[]): string {
  return renderToStaticMarkup(createElement(MergeQueue, { landings, tasks: tasks() }));
}

test("the merge queue lists every committed branch, with a search once it is long", () => {
  const rows = Array.from({ length: 36 }, (_, i) => landing({
    id: `l${i}`,
    taskId: "t-api",
    branchName: `swarm/mvp-${String(i).padStart(4, "0")}`,
    status: "landed",
    attempt: 1,
    endedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
  const html = queueHtml(rows);
  assert.equal(html.match(/aria-label="Copy branch name swarm\/mvp-/g)?.length, 36);
  assert.match(html, /aria-label="Search the merge queue"/);
  assert.ok(!queueHtml(rows.slice(0, 3)).includes("Search the merge queue"));
});

test("the merge queue offers older branches only when there are more than it was sent", () => {
  const rows = Array.from({ length: 10 }, (_, i) => landing({
    id: `l${i}`, taskId: "t-api", status: "landed", attempt: 1, endedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
  const loadFinished = () => Promise.resolve({ landings: [], next: null });
  const render = (total: number) => renderToStaticMarkup(createElement(MergeQueue, {
    landings: rows, tasks: tasks(), summary: { total, committed: total }, loadFinished,
  }));
  assert.match(render(36), />Show older branches<\/button>/);
  assert.match(render(36), /36 branches/);
  assert.doesNotMatch(render(10), /Show older branches/);
});

test("a branch retried after its older page loaded is drawn once, as the live row", () => {
  const failedThen = landing({ id: "old", taskId: "t-api", status: "failed", attempt: 1, endedAt: "2026-01-01T09:00:00.000Z" });
  const view = mergeQueueView({
    landings: [landing({ id: "old", taskId: "t-api", status: "queued", attempt: 1 })],
    titles: new Map(), needle: "", total: 20, paged: true,
    older: { rows: [failedThen], next: null }, found: null, loadError: false,
  });
  assert.deepEqual(view.shown.map((row) => [row.id, row.status]), [["old", "queued"]]);
});

test("the merge queue drops the last search's matches as soon as the search changes", () => {
  const match = landing({ id: "m", taskId: "t-api", status: "landed", branchName: "swarm/api-1" });
  const base = { landings: [], titles: new Map<string, string>(), total: 20, paged: true, older: null, loadError: false };
  const view = mergeQueueView({ ...base, needle: "apix", found: { query: "api", rows: [match], next: 50 } });
  assert.deepEqual(view.shown, [], "the old matches are not shown under the new search");
  assert.equal(view.searching, true);
  assert.equal(view.next, null, "and no page of the old search is offered");
  const failed = mergeQueueView({ ...base, needle: "apix", found: null, loadError: true });
  assert.equal(failed.searching, false, "a failed search says so rather than searching forever");
  const answered = mergeQueueView({ ...base, needle: "api", found: { query: "api", rows: [match], next: 50 } });
  assert.deepEqual(answered.shown.map((row) => row.id), ["m"]);
  assert.equal(answered.next, 50);
});

test("the merge queue says what is landing, what is waiting, and what went in", () => {
  const html = queueHtml([
    landing({ id: "a", taskId: "t-api", status: "landed", attempt: 1, endedAt: "2026-01-01T10:00:00.000Z" }),
    landing({ id: "b", taskId: "t-web", status: "landing", attempt: 1, position: 1 }),
    landing({ id: "c", taskId: "t-docs", status: "queued", position: 2 }),
  ]);
  assert.match(html, /Merge queue/);
  assert.match(html, /Merging/);
  assert.match(html, /Waiting/);
  assert.match(html, /Committed/);
  assert.match(html, /Branches: 1 waiting/);
  assert.equal(html.match(/aria-label="Copy branch name swarm\/checkout-aaaa1111"/g)?.length, 3);
  assert.doesNotMatch(html, /title="Copy branch name:/);
  assert.equal(html.match(/class="swarm-queue-copy-icon"/g)?.length, 3);
  assert.doesNotMatch(html, />Copy<\/span>/);
  assertNoDashes(html, "the merge queue");
});

test("the merge queue names the destination and offers checkout after release", () => {
  const props = {
    landings: [landing({ status: "landed" })],
    tasks: tasks(),
    summary: { total: 9, committed: 9 },
    destination: "swarm/todo-app-mvp",
    swarmDone: true,
    onReleaseBranch: () => {},
  };
  const held = renderToStaticMarkup(createElement(MergeQueue, {
    ...props,
    checkout: { mode: "worktree" as const, released: false },
  }));
  assert.match(held, /All 9 task branches committed/);
  assert.match(held, /swarm\/todo-app-mvp/);
  assert.match(held, /Release branch for checkout/);

  const released = renderToStaticMarkup(createElement(MergeQueue, {
    ...props,
    checkout: { mode: "worktree" as const, released: true },
  }));
  assert.match(released, /git switch swarm\/todo-app-mvp/);
  assert.doesNotMatch(released, /Release branch for checkout/);
});

test("every landing status draws a tone the stylesheet actually defines", () => {
  /**
   * A tone name with no rule behind it draws as the default grey,
   * silently, so a conflict and a queued row would be the same dot. The
   * six here are the board's own, and the stylesheet is read rather
   * than assumed.
   */
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const statuses: SwarmLanding["status"][] = ["queued", "landing", "landed", "conflicted", "failed", "cancelled"];
  for (const status of statuses) {
    const html = queueHtml([landing({ status })]);
    const tone = /class="dot" data-state="([a-z]+)"/.exec(html)?.[1];
    assert.ok(tone, `${status} draws a dot`);
    const defined = tone === "idle" || css.includes(`.dot[data-state="${tone}"]`);
    assert.ok(defined, `${status} draws as "${tone}", which the stylesheet does not define`);
  }
});

test("the swarm page contains its hidden labels, so only it scrolls", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const scroller = [...css.matchAll(/^\.swarm-page \{([^}]*)\}/gm)]
    .map((match) => match[1]!)
    .find((body) => /overflow-y:\s*auto/.test(body));
  assert.ok(scroller, "the swarm page scrolls itself");
  assert.match(scroller, /position:\s*relative/);
});

test("what git said about a conflict is printed as text, and only while it stands", () => {
  const conflict = queueHtml([
    landing({ status: "conflicted", attempt: 2, error: "CONFLICT (content): Merge conflict in <script>x</script>" }),
  ]);
  // Agent adjacent output, escaped by React rather than trusted.
  assert.ok(!conflict.includes("<script>x</script>"));
  assert.match(conflict, /&lt;script&gt;/);
  assert.match(conflict, /Merge attempt 2/);
  assert.match(conflict, /nothing else is merged until this is settled/);

  // A landed row's error is history, and printing it would read as a
  // failure on work that is in.
  const landed = queueHtml([landing({ status: "landed", error: "an earlier attempt said this" })]);
  assert.ok(!landed.includes("an earlier attempt said this"));
});

test("a conflict nobody is on says the queue is still asking, not that it gave up", () => {
  /**
   * The words have to match what the server does. A conflict with no
   * resolver named is not a conflict the queue has abandoned: an agent
   * is asked for on every pass, and the ordinary reason there is none
   * yet is a team with no agent hours left for the moment. The panel
   * said "nothing is reconciling this branch", which read as a dead end
   * and sent people to cancel the swarm.
   */
  const waiting = queueHtml([landing({ status: "conflicted", error: "CONFLICT (content) in one file" })]);
  assert.match(waiting, /No agent is on this branch yet/);
  assert.match(waiting, /asked for each time the swarm is reconciled/);
  assert.ok(!waiting.includes("Nothing is reconciling"));

  const working = queueHtml([
    landing({ status: "conflicted", resolverRunId: "run-1", error: "CONFLICT (content) in one file" }),
  ]);
  assert.match(working, /An agent is reconciling this branch/);
  assertNoDashes(`${waiting}${working}`, "the merge queue's conflict note");
});

test("a swarm with nothing accepted yet says so rather than drawing an empty list", () => {
  const html = queueHtml([]);
  assert.match(html, /No branches yet/);
  assert.ok(!html.includes("swarm-queue-row"));
});

test("no dash reaches a reader, in any swarm source", () => {
  const roots = ["src/swarm", "src/components"];
  const offenders: string[] = [];
  for (const root of roots) {
    for (const name of readdirSync(new URL(`../${root}`, import.meta.url))) {
      if (!/^(Swarm|BoardModeToggle|CompletionRing|NewSwarm|MergeQueue|Reopen)/.test(name) && root === "src/components") continue;
      if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
      const text = readFileSync(new URL(`../${root}/${name}`, import.meta.url), "utf8");
      if (text.includes("\u2014") || text.includes("\u2013")) offenders.push(`${root}/${name}`);
    }
  }
  assert.deepEqual(offenders, []);
});

/* ---------------------------------------------------------------- *
 * Reopening a swarm: the follow up, in both views and in the dialog.
 * ---------------------------------------------------------------- */

/** A tree with a follow up subtree in it, as a reopen leaves one. */
function reopenedTasks(): SwarmTask[] {
  const base = tasks();
  const first = base[0]!;
  return [
    ...base,
    {
      ...first,
      id: "t-follow",
      parentId: null,
      position: 9,
      nodeType: "plan",
      status: "working",
      attention: "none",
      title: "Follow up 1",
      description: "Address the review comments on the totals module.",
      followUpInstruction: "Address the review comments on the totals module.",
      report: null,
      commits: [],
    },
    {
      ...first,
      id: "t-follow-leaf",
      parentId: "t-follow",
      position: 0,
      nodeType: "leaf",
      status: "working",
      attention: "none",
      title: "Rename the totals helper",
      description: "",
      followUpInstruction: null,
      report: null,
      commits: [],
    },
  ];
}

test("a follow up subtree is marked in the tree and in the outline, and says what it was asked for", () => {
  /**
   * The point of the mark is that a person opening a reopened swarm
   * can tell the first pass from what the review asked for without
   * reading every title. The instruction itself is printed once, on
   * the node the reopen made: twenty copies of one sentence is not a
   * label.
   */
  const model = buildSwarmModel(reopenedTasks(), { now: NOW });
  const root = model.byId.get("t-follow")!;
  const leaf = model.byId.get("t-follow-leaf")!;
  assert.equal(root.followUp?.rootId, "t-follow");
  assert.equal(leaf.followUp?.rootId, "t-follow", "the mark reaches the whole subtree");
  assert.equal(model.nodes[0]?.followUp, null, "and stops at the first pass");

  const tree = renderToStaticMarkup(
    createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }),
  );
  assert.equal((tree.match(/data-follow-up/g) ?? []).length, 2, "both nodes of the subtree carry the mark");
  assert.match(tree, /Address the review comments on the totals module\./);

  const outline = renderToStaticMarkup(
    createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }),
  );
  assert.equal((outline.match(/data-follow-up/g) ?? []).length, 2, "the outline says the same thing");
  assert.match(outline, /Address the review comments/);
  assertNoDashes(`${tree}${outline}`, "the follow up labels");
});

test("the reopen dialog says what reopening will actually do to the pull requests", () => {
  /**
   * A person choosing between a reopen and a new swarm is choosing on
   * three facts: the branch stays the same, the pull requests that are
   * open are updated rather than joined by a second set, and what
   * landed stays landed. The dialog itself lives behind a portal, so
   * what is held here is the sentences it draws.
   */
  const one = reopenEffectLines({ branchName: "swarm/checkout" }, [
    { id: "pr", repoUrl: "https://github.com/acme/app", number: 12, url: "https://github.com/acme/app/pull/12", headSha: "abc" },
  ], 3);
  assert.match(one[0]!, /carries on swarm\/checkout/);
  assert.ok(!one[0]!.includes("second branch is"), "no second branch is offered");
  assert.match(one[1]!, /acme\/app #12 is updated when the follow up finishes/);
  assert.match(one[1]!, /rather than a second one being opened/);
  assert.match(one[2]!, /3 committed tasks stay committed/);

  const none = reopenEffectLines({ branchName: null }, [], 0);
  assert.match(none[1]!, /has opened no pull request yet/);
  assert.match(none[2]!, /Nothing has been merged through the merge queue yet/);

  const many = reopenEffectLines({ branchName: "swarm/x" }, [
    { id: "a", repoUrl: "https://github.com/acme/app", number: 12, url: null, headSha: null },
    { id: "b", repoUrl: "https://github.com/acme/api", number: 3, url: null, headSha: null },
  ], 1);
  assert.match(many[1]!, /The 2 pull requests it already opened \(acme\/app #12, acme\/api #3\)/);
  assert.match(many[2]!, /The 1 committed task stays committed/);

  assertNoDashes([...one, ...none, ...many].join(" "), "the reopen dialog's sentences");
});

test("the reopen dialog refuses a ceiling that would start nothing, before the server has to", () => {
  /**
   * The server refuses this too, and has to: a swarm put back to
   * running that the coordinator will not spawn on is a board that
   * says it is working and never moves. The dialog asks the same two
   * questions so a person is told while the field is still in front
   * of them.
   */
  const done = { status: "done" as SwarmStatus, budgetUsd: 10, timeLimitMin: null };
  assert.equal(ceilingRefusal(done, 4, 10, null), null, "room under the budget is fine");
  assert.match(ceilingRefusal(done, 10, 10, null) ?? "", /Raise the budget/, "none is not");
  assert.equal(ceilingRefusal(done, 10, 25, null), null, "raising it is the way through");
  assert.equal(ceilingRefusal(done, 4, null, null), null, "and clearing it entirely is allowed");

  const late = { status: "timed_out" as SwarmStatus, budgetUsd: null, timeLimitMin: 60 };
  assert.match(ceilingRefusal(late, 4, null, 60) ?? "", /Raise it, or clear it/);
  assert.equal(ceilingRefusal(late, 4, null, 240), null);
  assert.equal(ceilingRefusal(late, 4, null, null), null);

  assert.match(ceilingRefusal(done, 4, Number.NaN, null) ?? "", /number of dollars/);
  assert.match(ceilingRefusal(done, 4, null, 0) ?? "", /whole number of minutes/);
});

test("Reopen is offered on a swarm that has ended and on nothing else", () => {
  for (const status of ["done", "stopped", "failed", "budget_exhausted", "timed_out"] as SwarmStatus[]) {
    assert.equal(canReopen(status), true, `${status} can be reopened`);
  }
  for (const status of ["planning", "running", "waiting", "paused"] as SwarmStatus[]) {
    assert.equal(canReopen(status), false, `${status} cannot`);
  }
});

test("a document swarm names its deliverable and offers to open it", () => {
  /**
   * The assembled document is what a document swarm was for, so the
   * page says so and puts it first. Nothing here renders it: opening
   * one hands it to the viewer a card's artifacts open in, which is
   * where the rule lives that keeps agent bytes off this origin.
   */
  const artifacts = [
    {
      id: "a1",
      runId: "r1",
      swarmTaskId: null,
      stageSlug: "document",
      stageName: "Document",
      path: "docs/queue-migration.md",
      kind: "markdown" as const,
      mime: "text/markdown",
      size: 900,
      createdAt: "2026-09-04T11:00:00.000Z",
    },
    {
      id: "a2",
      runId: "r2",
      swarmTaskId: "t-1",
      stageSlug: "worker",
      stageName: "Worker",
      path: "artifacts/diagram.png",
      kind: "image" as const,
      mime: "image/png",
      size: 12,
      createdAt: "2026-09-04T10:00:00.000Z",
    },
  ];

  const asDocument = renderToStaticMarkup(
    createElement(SwarmArtifacts, { artifacts, deliverable: "document", onOpen: () => {} }),
  );
  assert.match(asDocument, /The document/);
  assert.match(asDocument, /docs\/queue-migration\.md/);
  assert.match(asDocument, /Combined document, committed to the swarm branch/);
  assert.match(asDocument, /artifacts\/diagram\.png/, "and whatever else the swarm captured");

  const asCode = renderToStaticMarkup(
    createElement(SwarmArtifacts, { artifacts, deliverable: "code", onOpen: () => {} }),
  );
  assert.match(asCode, /Artifacts/);
  assert.ok(!asCode.includes("Combined document"), "a code swarm has no assembled document");

  // A swarm that produced nothing carries no empty box.
  assert.equal(
    renderToStaticMarkup(createElement(SwarmArtifacts, { artifacts: [], deliverable: "code" })),
    "",
  );
  assertNoDashes(`${asDocument}${asCode}`, "the artifacts panel");
});

/* ---------------------------------------------------------------- *
 * The brief folds, so the diagram gets the screen.
 * ---------------------------------------------------------------- */

test("the details rail opens beside the tree with the goal in full, and hiding it leaves a strip that brings it back", () => {
  const detail = seedSwarms("p1", NOW).find((entry) => entry.swarm.id === "sw-api")!;
  const html = renderToStaticMarkup(
    createElement(SwarmPage, {
      detail,
      model: buildSwarmModel(detail.tasks, { now: NOW }),
      view: "tree",
      onView: () => {},
      selectedId: null,
      onSelect: () => {},
      onToggleNode: () => {},
      surfaces: modeSurfaces("multi"),
      actions: {
        onPause: () => {},
        onResume: () => {},
        onStop: () => {},
        onReopen: () => {},
        onDelete: () => {},
        onArchive: () => {},
        onRestore: () => {},
        onWorkers: () => {},
        onSettings: () => {},
        onAnswer: () => {},
      },
    }),
  );
  // Open by default, in a test as in a browser that has never hidden it.
  assert.match(html, /class="swarm-body" data-rail="open"/);
  assert.match(html, /aria-label="Hide details" title="Hide details" aria-expanded="true"/);
  assert.ok(html.includes(detail.swarm.goal), "the goal is on the page in full");
  assert.ok(html.indexOf('class="swarm-main"') < html.indexOf('class="swarm-rail"'), "the tree comes first, the rail beside it");
  assert.ok(html.includes("swarm-spend-summary"), "the figures are on the page above both");
  assert.doesNotMatch(html, /swarm-rail-strip/, "no strip while the rail is open");
  assert.match(html, /<span class="swarm-section-title">Task tree<\/span>/);

  // Hidden by this browser: the strip stands in for the rail, with a
  // button per card, and the one sentence about what the swarm waits
  // on stays above both.
  const waiting = { ...detail, swarm: { ...detail.swarm, status: "planning" as const }, plannerRun: { ...detail.plannerRun!, status: "failed" as const, error: "spawn failed" } };
  const folded = renderToStaticMarkup(
    createElement(SwarmPage, {
      detail: waiting,
      model: buildSwarmModel(waiting.tasks, { now: NOW }),
      view: "tree",
      onView: () => {},
      selectedId: null,
      onSelect: () => {},
      onToggleNode: () => {},
      surfaces: modeSurfaces("multi"),
      railStorage: memoryStorage({ "bento:swarmRail": "closed" }),
      actions: {
        onPause: () => {},
        onResume: () => {},
        onStop: () => {},
        onReopen: () => {},
        onDelete: () => {},
        onArchive: () => {},
        onRestore: () => {},
        onWorkers: () => {},
        onSettings: () => {},
        onAnswer: () => {},
      },
    }),
  );
  assert.match(folded, /class="swarm-body" data-rail="closed"/);
  assert.match(folded, /class="swarm-rail-strip" role="toolbar" aria-label="Swarm details, collapsed"/);
  assert.match(folded, /aria-label="Show details"/);
  assert.match(folded, /aria-label="Goal and plan sources"/);
  assert.match(folded, /aria-label="Artifacts, 0"/);
  assert.match(folded, /aria-label="Pull request #4127"/, "the strip names the pull request this swarm opened");
  assert.doesNotMatch(folded, /aria-label="Hide details"[^>]*aria-expanded="true"/);
  assert.ok(folded.includes("swarm-spend-summary") && folded.includes("swarm-worker-control"), "spend and workers never fold with the rail");
  // This swarm has a plan and a planner that stopped, so what it waits
  // on is approval of the saved plan; that sentence is on the page.
  assert.ok(folded.includes("Review the diagram, then approve the plan to start ready workers."), "what the swarm waits on a person for is never folded away");
});

/* ---------------------------------------------------------------- *
 * The drawer, the header and the merge queue offer what the routes
 * accept, and say what each node is actually waiting on.
 * ---------------------------------------------------------------- */

/** A node shaped like the "slow" leaf, with whatever a test needs on it. */
function node(id: string, extra: Partial<SwarmTask> = {}): SwarmTask {
  const slow = tasks().find((row) => row.id === "slow")!;
  return { ...slow, id, title: id, assignedRunId: null, attention: "none", flags: {}, startedAt: null, ...extra };
}

function drawerHtml(task: SwarmTask, all: SwarmTask[] = [task], extra: Record<string, unknown> = {}) {
  const model = buildSwarmModel(all, { now: NOW, runningTaskIds: new Set() });
  return renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task, node: model.byId.get(task.id)!, onClose: () => {},
    onStartOver: () => {}, onRetry: () => {}, onRetryLanding: () => {}, onFixForward: () => {},
    onMarkDone: () => {}, onCancel: () => {}, onSplit: () => {}, onAddTask: () => {}, onEdit: () => {},
    ...extra,
  }));
}

test("the drawer offers a merge queue retry only where the route would take it", () => {
  // The production shape: a landing error on the row, and a route that
  // answered "This task has no failed merge queue entry to retry."
  const refused = node("t", { status: "failed", flags: { landingError: "gone" }, canRetryLanding: false });
  assert.doesNotMatch(drawerHtml(refused), /Retry merge queue/);
  const taken = { ...refused, canRetryLanding: true };
  assert.match(drawerHtml(taken), /Retry merge queue/);
  // A conflict the resolver gave up on carries no landing error, and the
  // route still takes it.
  const conflict = node("c", { status: "failed", attention: "conflict", flags: { conflict: "CONFLICT in a.ts" }, canRetryLanding: true });
  assert.match(drawerHtml(conflict), /Retry merge queue/);
});

test("a reported leaf waits for the planner's review rather than reading as pending", () => {
  const reported = node("r", { status: "working", report: "Implemented it." });
  const html = drawerHtml(reported);
  assert.match(html, /waiting for review/);
  assert.match(html, /Its report is waiting for the planner/);
  assert.doesNotMatch(html, /pending/);
  assert.doesNotMatch(html, /Waiting for an agent to start/);
  // With its agent still in the sandbox it is working, whatever it reported.
  const model = buildSwarmModel([reported], { now: NOW, runningTaskIds: new Set(["r"]) });
  const live = renderToStaticMarkup(createElement(SwarmNodeDrawer, { task: reported, node: model.byId.get("r")!, onClose: () => {} }));
  assert.doesNotMatch(live, /waiting for review/);
  assert.doesNotMatch(live, /swarm-review-status/);
});

test("a reported leaf says in its badge, next step, and worker logs where the planner is with it", () => {
  const reviewing = drawerHtml(node("r", { status: "working", report: "Implemented it.", review: "reviewing" }));
  assert.match(reviewing, /planner reviewing/);
  assert.match(reviewing, /The planner is reviewing its report/);
  assert.match(reviewing, /class="swarm-review-status" role="status" data-review="reviewing"/);
  const restarting = drawerHtml(node("r", { status: "working", report: "Implemented it.", review: "restarting" }));
  assert.match(restarting, /planner restarting/);
  assert.match(restarting, /planner stopped before it could review the report, and Bento is restarting it/);
  // An accepted leaf's landing speaks for it, whatever review the server last sent.
  const accepted = drawerHtml(node("r", { status: "working", report: "Implemented it.", flags: { accepted: true }, review: "reviewing" }));
  assert.doesNotMatch(accepted, /planner reviewing|swarm-review-status/);
});

test("a failed leaf is never waiting to land, and a conflict the resolver gave up on says it already tried", () => {
  const model = buildSwarmModel([node("f", { status: "failed", flags: { accepted: true } })], { now: NOW });
  assert.equal(model.byId.get("f")!.landing, null, "an acceptance left from an earlier attempt is not this failure's");

  const conflict = node("c", { status: "failed", attention: "conflict", flags: { conflict: "CONFLICT in a.ts" } });
  const html = drawerHtml(conflict);
  assert.doesNotMatch(html, /waiting to merge/);
  assert.match(html, /could not resolve it/);
  assert.doesNotMatch(html, /An agent will try to resolve the conflict/);
  assertNoDashes(html, "a conflict failure");
});

test("a task sent back after the swarm's checks failed does not blame its worker", () => {
  const sentBack = node("s", {
    status: "assigned", attention: "failed",
    flags: { rejection: "Your branch was accepted and landed onto the swarm's branch, and the swarm's branch then failed its checks.\n\nnpm test failed" },
  });
  assert.equal(checksFailedAfterLanding(sentBack), true);
  const html = drawerHtml(sentBack);
  assert.match(html, /the swarm&#x27;s checks then failed/);
  assert.match(html, /A new attempt starts automatically/);
  assert.doesNotMatch(html, /The worker failed/);
});

test("a failed plan node with nothing under it says its planner wrote no tasks", () => {
  const plan = node("p", { nodeType: "plan", status: "failed", attention: "failed" });
  const html = drawerHtml(plan);
  assert.match(html, /stopped without writing any tasks/);
  assert.doesNotMatch(html, /A task below this plan failed/);
  assert.match(html, /class="btn btn-primary"[^>]*>Add task</, "adding a task is what the server allows on it");
  const withChild = drawerHtml(plan, [plan, node("child", { parentId: "p", status: "failed" })]);
  assert.match(withChild, /A task below this plan failed/);
});

test("an assigned leaf that will not start says why, when the console can tell", () => {
  const swarm = { status: "running" as SwarmStatus, settings: { workerProfileId: "agent-worker" } as SwarmDetail["swarm"]["settings"] };
  const first = node("first", { status: "working", title: "Build the API" });
  const second = node("second", { status: "assigned", parentId: "first", parentRelation: "depends_on" });
  assert.match(leafStartBlocker(second, [first, second], swarm)!, /Waiting for "Build the API" to finish first\. It is in progress\./);
  const ready = node("ready", { status: "assigned" });
  assert.equal(leafStartBlocker(ready, [ready], swarm), null);
  assert.match(leafStartBlocker(ready, [ready], { ...swarm, status: "paused" })!, /The swarm is paused/);
  assert.match(leafStartBlocker(ready, [ready], { ...swarm, settings: { ...swarm.settings, workerProfileId: null } })!, /no worker agent/);
  assert.equal(leafStartBlocker({ ...ready, agentProfileId: "agent-x" }, [ready], { ...swarm, settings: { ...swarm.settings, workerProfileId: null } }), null,
    "a leaf with an agent of its own does not need the swarm's");

  const html = drawerHtml(second, [first, second], { startBlocker: leafStartBlocker(second, [first, second], swarm) });
  assert.match(html, /Waiting for &quot;Build the API&quot; to finish first/);
  assertNoDashes(html, "a blocked leaf");
});

test("split is offered only where the route would split", () => {
  for (const status of ["working", "landed", "done"] as const) {
    assert.doesNotMatch(drawerHtml(node("x", { status })), /Split task/, status);
  }
  assert.match(drawerHtml(node("x", { status: "failed" })), /Split task/);
  const parent = node("parent", { status: "failed" });
  assert.doesNotMatch(drawerHtml(parent, [parent, node("dep", { parentId: "parent", parentRelation: "depends_on" })]), /Split task/,
    "a leaf with dependent work under it is not split");
});

test("the drawer hides what a finished swarm's routes refuse, and says why once", () => {
  const failed = node("f", { status: "failed" });
  const done = drawerHtml(failed, [failed], { swarmStatus: "done" });
  assert.doesNotMatch(done, />Retry task<|Retry worker|Retry in the same sandbox|Cancel task|Split task|Add dependent task|Fix forward/);
  assert.match(done, />Mark done</, "the done route still takes it");
  assert.match(done, /This swarm is done\. Add a follow up to change its work\./);

  const stopped = drawerHtml(failed, [failed], { swarmStatus: "stopped" });
  assert.doesNotMatch(stopped, />Retry task<|Mark done|Cancel task|Split task/);
  assert.match(stopped, /This swarm was stopped/);

  // A failed swarm is the one a person unsticks: retry, cancel and split
  // are taken there, and only adding work waits for a follow up.
  const failing = drawerHtml(failed, [failed], { swarmStatus: "failed" });
  assert.match(failing, />Retry task</);
  assert.match(failing, /Cancel task/);
  assert.match(failing, /Split task/);
  assert.doesNotMatch(failing, /Add dependent task/);
  assert.equal(taskActionRefusal("failed", "cancel"), null);
  assert.equal(taskActionRefusal("failed", "split"), null);
  assert.match(taskActionRefusal("failed", "add")!, /follow up/);
  assert.equal(taskActionRefusal("done", "markDone"), null);
  assert.equal(taskActionRefusal("running", "retry"), null);
  assertNoDashes(done + stopped + failing, "the drawer on a finished swarm");
});

test("marking an accepted leaf done says its branch will not be landed", () => {
  assert.match(markDoneConfirmText(true), /will not be: marking it done takes it out of the merge queue/);
  assert.doesNotMatch(markDoneConfirmText(false), /merge queue/);
  const accepted = drawerHtml(node("a", { status: "working", report: "done", flags: { accepted: true } }));
  assert.match(accepted, /Its branch is not merged\./);
  assert.doesNotMatch(drawerHtml(node("b", { status: "failed" })), /Its branch is not landed/);
  assertNoDashes(markDoneConfirmText(true), "the mark done confirmation");
});

test("a swarm stopped by a ceiling offers raising it, not Approve plan or Resume", () => {
  for (const [status, label] of [["budget_exhausted", "Raise budget"], ["timed_out", "Raise time limit"]] as const) {
    const html = pageHtml("multi", status);
    assert.match(html, new RegExp(`class="btn btn-primary swarm-main-action"[^>]*>${label}</button>`), status);
    assert.doesNotMatch(html, />Approve plan<|>Resume work</, status);
    assert.match(html, />Add follow up<\/button>/, status);
    assert.match(html, />Archive<\/button>/, status);
    assertNoDashes(html, status);
  }
});

test("a waiting swarm says so and can be paused, and an idle running swarm says what it waits on", () => {
  const waiting = pageHtml("multi", "waiting", { approveAllLeaves: true });
  assert.match(waiting, /This swarm is waiting for you/);
  assert.match(waiting, />Pause work<\/button>/);

  const idleTasks = [
    node("rev", { status: "working", report: "Implemented it." }),
    node("bad", { status: "failed" }),
    node("first", { status: "working", report: null, assignedRunId: null }),
    node("held", { status: "assigned", parentId: "first", parentRelation: "depends_on" }),
  ];
  const idle = pageHtml("multi", "running", { extra: () => ({ tasks: idleTasks, landings: [], activeRunCount: 0 }) });
  assert.match(idle, /No agent is running right now: 1 report is waiting for the planner to review it; 1 failed task can be retried from its drawer; 1 task is waiting for a task it depends on\./);
  assertNoDashes(idle, "the idle header");

  const busy = pageHtml("multi", "running", { extra: () => ({ tasks: idleTasks, landings: [], activeRunCount: 1 }) });
  assert.doesNotMatch(busy, /No agent is running/);
  const swarm = { ...seedSwarms("p1", NOW)[0]!.swarm, status: "running" as SwarmStatus };
  assert.equal(idleWords({ swarm, tasks: idleTasks, activeRunCount: 0, landings: [landing({ status: "landing" })] }), null,
    "a branch landing is the swarm at work");
});

test("a failed merge queue row offers its own retry where the route would take it", () => {
  const all = [node("t-1", { status: "failed", flags: { landingError: "x" }, canRetryLanding: true }), node("t-2", { status: "failed", canRetryLanding: false })];
  const rows = [
    landing({ id: "a", taskId: "t-1", status: "failed", endedAt: "2026-01-01T10:00:00.000Z" }),
    landing({ id: "b", taskId: "t-2", status: "failed", endedAt: "2026-01-01T09:00:00.000Z" }),
  ];
  const html = renderToStaticMarkup(createElement(MergeQueue, { landings: rows, tasks: all, onRetryLanding: () => {} }));
  assert.equal(html.match(/>Retry merge queue</g)?.length, 1, "only the row the route would take");
  const closed = renderToStaticMarkup(createElement(MergeQueue, { landings: rows, tasks: all, onRetryLanding: () => {}, swarmStatus: "done" }));
  assert.doesNotMatch(closed, /Retry merge queue/, "a done swarm's queue is closed");
});

test("a withdrawn row says why, and a queued row waiting out a backoff says how long", () => {
  const html = renderToStaticMarkup(createElement(MergeQueue, {
    now: NOW,
    tasks: tasks(),
    landings: [
      landing({ id: "w", status: "cancelled", endedAt: "2026-01-01T10:00:00.000Z" }),
      landing({ id: "q", status: "queued", notBefore: new Date(NOW + 4.5 * 60_000).toISOString() }),
    ],
  }));
  assert.match(html, /This branch left the queue when its task was retried, marked done or cancelled, or the swarm was stopped\./);
  assert.match(html, /The next one is in about 5 minutes\./);
  assert.equal(backoffMinutes(new Date(NOW - 1000).toISOString(), NOW), null, "a backoff that has passed is no wait");
  assert.equal(backoffMinutes(null, NOW), null);
  assertNoDashes(html, "the merge queue notes");
});

/**
 * An agent in its sandbox is drawn as the orb, on the planner and on
 * every node it is working, in both views and in the node's drawer.
 * The dot stays for everything that is not an agent processing: a
 * planner waiting for a run slot, a leaf waiting on its sandbox.
 */
test("a working planner and a working leaf draw the orb; waiting ones keep the dot", () => {
  const planner = (status: SwarmPlannerRun["status"]): SwarmPlannerRun => ({
    id: "p", status, error: null, agent: { name: "Planner", cli: "claude-code", model: "opus" },
    queuedAt: new Date(0).toISOString(), startedAt: new Date(0).toISOString(), endedAt: null,
  });
  const running = renderToStaticMarkup(createElement(SwarmPlannerStep, {
    run: planner("running"), now: 1000, onRetry: () => {}, canRetry: false, variant: "tree",
  }));
  assert.match(running, /aria-label="Planner working"/);
  assert.doesNotMatch(running, /class="dot"/);
  const queued = renderToStaticMarkup(createElement(SwarmPlannerStep, {
    run: planner("queued"), now: 1000, onRetry: () => {}, canRetry: false, variant: "tree",
  }));
  assert.doesNotMatch(queued, /aria-label="Planner working"/);
  assert.match(queued, /class="dot" data-state="running"/);

  const active = buildSwarmModel(tasks(), { now: 60 * 60 * 1000, runningTaskIds: new Set(["slow"]) });
  const idle = buildSwarmModel(tasks(), { now: 60 * 60 * 1000, runningTaskIds: new Set() });
  const task = tasks().find((row) => row.id === "slow")!;
  for (const [model, orbs] of [[active, 1], [idle, 0]] as const) {
    const tree = renderToStaticMarkup(createElement(SwarmTree, { model, selectedId: null, onSelect: () => {}, onToggle: () => {} }));
    const outline = renderToStaticMarkup(createElement(SwarmOutline, { model, selectedId: null, onSelect: () => {} }));
    const drawer = renderToStaticMarkup(createElement(SwarmNodeDrawer, { task, node: model.byId.get("slow")!, onClose: () => {} }));
    for (const html of [tree, outline, drawer]) {
      assert.equal(html.match(/aria-label="Agent working"/g)?.length ?? 0, orbs);
    }
  }
});

test("a leaf's drawer offers a message to its worker, and says where it goes", () => {
  const model = buildSwarmModel(tasks(), { now: 60 * 60 * 1000, runningTaskIds: new Set(["slow"]) });
  const task = tasks().find((row) => row.id === "slow")!;
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task, node: model.byId.get("slow")!, onClose: () => {}, onMessage: async () => ({ live: true }), onStopWorker: () => {},
  }));
  assert.match(html, /aria-label="Message the worker"/);
  assert.match(html, /class="composer"/, "the card conversation's composer: field, stop and send on one line");
  assert.match(html, /aria-label="Stop the agent"/, "a working leaf offers Stop beside the field");
  // The working row is the drawer's own: a leaf with no log stream has
  // nothing to report, so it opens with no "is working" row at all.
  assert.doesNotMatch(html, /Worker agent is working/);
  assert.doesNotMatch(html, /composer-hint/, "nothing under the field: the receipt says where a message went");
  assertNoDashes(html, "the worker composer");
  // No handler, no composer: a drawer with nowhere to send it offers nothing.
  const bare = renderToStaticMarkup(createElement(SwarmNodeDrawer, { task, node: model.byId.get("slow")!, onClose: () => {} }));
  assert.doesNotMatch(bare, /Message the worker/);
  // A finished leaf has nobody to talk to.
  const done = { ...task, status: "done" as const };
  const finished = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task: done, node: model.byId.get("slow")!, onClose: () => {}, onMessage: async () => ({ live: false }),
  }));
  assert.doesNotMatch(finished, /Message the worker/);
});

test("a working leaf whose worker has gone quiet offers both retries up front", () => {
  const model = buildSwarmModel(tasks(), { now: 60 * 60 * 1000, runningTaskIds: new Set(["slow"]) });
  const task = { ...tasks().find((row) => row.id === "slow")!, status: "working" as const, assignedRunId: "run-1" };
  const run = (quietMs: number | null) => ({
    id: "run-1", status: "running", queuedAt: "2026-10-14T00:00:00Z", startedAt: "2026-10-14T00:00:01Z",
    endedAt: null, error: null, quietMs,
  });
  const drawer = (quietMs: number | null) => renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task, node: model.byId.get("slow")!, onClose: () => {}, onRetry: () => {}, onStartOver: () => {},
    detail: { taskId: task.id, commits: [], events: [], runs: [run(quietMs)] },
  }));

  const quiet = drawer(WORKER_QUIET_HINT_MS + 4 * 60_000);
  assert.match(quiet, /No output from the worker for 14 minutes/);
  assert.match(quiet, /If the agent is stuck, retry the task\./);
  assert.match(quiet, /class="swarm-worker-quiet"[\s\S]*>Retry in the same sandbox<[\s\S]*>Retry task</);
  assertNoDashes(quiet, "the quiet worker hint");

  for (const html of [drawer(WORKER_QUIET_HINT_MS - 1), drawer(null)]) {
    assert.doesNotMatch(html, /swarm-worker-quiet|No output from the worker/);
    assert.match(html, /The worker is running/);
  }
});

test("a worker's silence ages with the page between reads", () => {
  const run = { id: "r", status: "running", queuedAt: "", startedAt: null, endedAt: null, error: null, quietMs: 60_000 };
  assert.equal(workerQuietMs(run, 1_000, 31_000), 90_000);
  assert.equal(workerQuietMs(run, 31_000, 1_000), 60_000, "a clock behind the read never shortens it");
  assert.equal(workerQuietMs({ ...run, quietMs: null }, 0, 0), null);
  assert.equal(workerQuietMs(undefined, 0, 0), null);
});


test("a new swarm blocked by capacity shows a launch notice instead of a failed planner or empty diagram", () => {
  const html = pageHtml("multi", "planning", { extra: () => ({
    tasks: [],
    plannerRun: {
      id: "capacity-planner", status: "failed", error: `sandbox provisioning failed: ${SANDBOX_CAPACITY_MESSAGE}`,
      agent: null, queuedAt: new Date(NOW).toISOString(), startedAt: null, endedAt: new Date(NOW).toISOString(),
    },
  }) });
  assert.match(html, /Waiting for capacity/);
  assert.match(html, /Your swarm is saved/);
  assert.match(html, /planner couldn&#x27;t start/);
  assert.match(html, /swarm-capacity-stage/);
  assert.doesNotMatch(html, /Planner failed|stalled|swarm-viewbar|swarm-planner-step/);
});

test("a retried planner leaves the capacity launch screen as soon as it is queued", () => {
  const html = pageHtml("multi", "planning", { extra: () => ({
    tasks: [],
    plannerRun: {
      id: "capacity-planner", status: "queued", error: `sandbox provisioning failed: ${SANDBOX_CAPACITY_MESSAGE}`,
      agent: null, queuedAt: new Date(NOW).toISOString(), startedAt: null, endedAt: null,
    },
  }) });
  assert.doesNotMatch(html, /swarm-capacity-stage|Waiting for capacity/);
  assert.match(html, /swarm-viewbar/);
});


for (const status of ["cancelled", "done", "landed"] as const) {
  test(`a ${status} worker does not show an old capacity failure as its current status`, () => {
    const task = { ...tasks().find((task) => task.nodeType === "leaf")!, status };
    const model = buildSwarmModel([task], { now: NOW });
    const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
      task, node: model.byId.get(task.id)!, onClose() {}, onRetry() {}, swarmStatus: "running",
      detail: { taskId: task.id, commits: [], events: [], runs: [{
        id: "capacity-worker", status: "failed", error: `sandbox provisioning failed: ${SANDBOX_CAPACITY_MESSAGE}`,
        queuedAt: new Date(NOW).toISOString(), startedAt: null, endedAt: new Date(NOW).toISOString(),
      }] },
    }));
    assert.doesNotMatch(html, /Waiting for capacity|Retry this worker when capacity is available|>Retry worker</);
    assert.equal((html.match(/class="capacity-notice"/g) ?? []).length, 1, "only the historical attempt keeps its notice");
    assert.ok(html.indexOf('class="capacity-notice"') > html.indexOf("Worker attempts"));
  });
}

test("a worker capacity failure explains that the worker never started and offers a non-destructive retry", () => {
  const task = { ...tasks().find((task) => task.nodeType === "leaf")!, status: "failed" as const, attention: "failed" as const };
  const model = buildSwarmModel([task], { now: NOW });
  const html = renderToStaticMarkup(createElement(SwarmNodeDrawer, {
    task, node: model.byId.get(task.id)!, onClose() {}, onRetry() {}, onStartOver() {}, swarmStatus: "running",
    detail: { taskId: task.id, commits: [], events: [], runs: [{
      id: "capacity-worker", status: "failed", error: `sandbox provisioning failed: ${SANDBOX_CAPACITY_MESSAGE}`,
      queuedAt: new Date(NOW).toISOString(), startedAt: null, endedAt: new Date(NOW).toISOString(),
    }] },
  }));
  assert.match(html, /Waiting for capacity/);
  assert.match(html, /This worker couldn&#x27;t start/);
  assert.match(html, />Retry worker</);
  assert.doesNotMatch(html, /Start this task over in a new sandbox/);
});

/**
 * A planner's later runs carry on its conversation, so they are drawn
 * without the boot steps. While such a run is still coming up the
 * steps stay, because nothing else says it is alive.
 */
test("a planner run after the first is drawn without its boot steps", () => {
  const events = [
    { type: "message", role: "system", text: "Starting sandbox.", progress: true },
    { type: "message", role: "system", text: "Agent started.", progress: true },
    { type: "message", role: "assistant", text: "Two leaves landed." },
  ] as RecordedRunEvent[];
  const render = (props: { continues?: boolean; running?: boolean; events?: RecordedRunEvent[] }) =>
    renderToStaticMarkup(createElement("div", null, createElement(RunConversationRows, { runId: "run-2", agentName: "Planner", events, ...props })));
  assert.match(render({}), /Agent started\./, "the first run shows how it started");
  assert.doesNotMatch(render({ continues: true }), /Starting sandbox|Agent started/);
  assert.match(render({ continues: true }), /Two leaves landed\./);
  assert.match(render({ continues: true, running: true, events: events.slice(0, 1) }), /Starting sandbox\./);
});
