import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BentoClient } from "@bento/api-client";
import { SwarmComposer } from "./SwarmComposer.js";
import { SwarmSettingsDialog } from "./SwarmSettingsFields.js";
import { DeleteSwarmDialog } from "./DeleteSwarmDialog.js";
import { ReopenDialog } from "./ReopenDialog.js";
import { SwarmStrip } from "./SwarmStrip.js";
import { SwarmNodeDrawer } from "./SwarmNodeDrawer.js";
import { SwarmRunOutput, SwarmRunOutputDrawer, SwarmWorkerOutputDrawer } from "./SwarmRunOutput.js";
import { orderArtifacts, SwarmPage } from "./SwarmPage.js";
import { SwarmPageSkeleton } from "./Skeleton.js";
import { swarmApi, type SwarmAgent, type SwarmPublishOutcome } from "../swarm/client.js";
import { createModelCache } from "../swarm/layout.js";
import { searchSwarmNodes } from "../swarm/search.js";
import { artifactsAfterRefetch } from "../swarm/artifacts.js";
import { leafStartBlocker } from "../swarm/waiting.js";
import type { ModeSurfaces } from "../swarm/plan.js";
import type {
  NewSwarmInput,
  SwarmArtifact,
  SwarmDetail,
  SwarmNodeDetail,
  SwarmSummary,
  SwarmTask,
} from "../swarm/types.js";
import {
  boardSearch,
  browserStorage,
  readSwarmId,
  readSwarmView,
  rememberSwarmId,
  rememberSwarmView,
  type SwarmView,
} from "../swarm/view-state.js";

/** Lazy: the drawer's canvas carries the markdown and diagram renderers. */
const SwarmArtifactDrawer = lazy(() =>
  import("./SwarmArtifactDrawer.js").then((m) => ({ default: m.SwarmArtifactDrawer })),
);

/**
 * Whether the board is at the phone breakpoint, asked of CSS: styles.css sets
 * `--swarm-phone` inside its max-width: 720px query, so the breakpoint has
 * one home. A phone draws only the outline.
 */
function usePhoneLayout(board: HTMLElement | null): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    if (!board) return;
    const read = () => setPhone(getComputedStyle(board).getPropertyValue("--swarm-phone").trim() === "1");
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, [board]);
  return phone;
}

const WORKING_NODE_REFRESH_MS = 60_000;

/**
 * The Swarms board. The only component that talks to the swarm endpoints,
 * through `swarmApi`; everything below takes plain data. The model is built
 * here once per change and shared by every ring, the tree and the outline.
 */

export function SwarmBoard({
  projectId,
  client,
  surfaces,
  repositoriesMissing = false,
  onAddRepository,
  onNewAgent,
  onManageAgents,
  agentProfiles,
}: {
  projectId: string;
  /**
   * The ordinary API client, for the artifact routes alone, which a swarm
   * shares with a card and which the viewer takes. Everything else goes
   * through `swarmApi`.
   */
  client: BentoClient;
  surfaces: ModeSurfaces;
  repositoriesMissing?: boolean;
  onAddRepository?: () => void;
  onNewAgent?: () => void;
  onManageAgents?: () => void;
  agentProfiles?: unknown;
}) {
  const storage = useMemo(() => browserStorage(), []);
  const [board, setBoard] = useState<HTMLDivElement | null>(null);
  const phone = usePhoneLayout(board);
  const [swarms, setSwarms] = useState<SwarmSummary[] | null>(null);
  const [switcherSlot, setSwitcherSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSwitcherSlot(document.getElementById("swarm-switcher-slot"));
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SwarmDetail | null>(null);
  const detailRequest = useRef(0);
  const [agents, setAgents] = useState<SwarmAgent[]>([]);
  const [view, setView] = useState<SwarmView>(() => readSwarmView(window.location.search, storage));
  const [expanded, setExpanded] = useState<string[]>([]);
  const [folded, setFolded] = useState<string[]>([]);
  const [nodeQuery, setNodeQuery] = useState("");
  const [taskId, setTaskId] = useState<string | null>(null);
  /**
   * The open node's commits and history, fetched when a node is opened:
   * reading commits greps a branch per repository for the node's trailer.
   * Keyed by node, so a switched drawer does not draw the previous node's
   * commits.
   */
  const [node, setNode] = useState<SwarmNodeDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [publish, setPublish] = useState<
    { swarmId: string; inFlight: "combined" | "stacked" | null; outcome: SwarmPublishOutcome | null } | null
  >(null);
  const [taskActionError, setTaskActionError] = useState("");
  /** Moved on a slow tick: it only decides which leaves are long running. */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const buildModel = useRef(createModelCache()).current;

  const loadSwarms = useCallback(
    (prefer?: string) => {
      return swarmApi
        .listSwarms(projectId)
        .then((rows) => {
          setSwarms(rows);
          setSelectedId((current) => {
            if (prefer && rows.some((row) => row.id === prefer)) return prefer;
            if (current && rows.some((row) => row.id === current)) return current;
            return readSwarmId(window.location.search, storage, projectId, rows);
          });
          setError("");
        })
        .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
    },
    [projectId, storage],
  );

  useEffect(() => {
    setSwarms(null);
    setDetail(null);
    setSelectedId(null);
    loadSwarms();
  }, [loadSwarms]);

  const loadNode = useCallback((swarmId: string, openTaskId: string) => {
    void swarmApi
      .getNode(swarmId, openTaskId)
      .then((next) => setNode(next))
      // A node whose detail could not be read still opens, from what the plan
      // row carries.
      .catch(() => setNode(null));
  }, []);

  const loadDetail = useCallback((swarmId: string) => {
    const request = ++detailRequest.current;
    return swarmApi
      .getSwarm(swarmId)
      .then((next) => {
        if (request !== detailRequest.current) return;
        setDetail(next);
        setError("");
      })
      .catch((err: unknown) => {
        if (request === detailRequest.current) setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  /**
   * Artifacts (loadArtifacts below) are their own request, and a failure is
   * not an error on the page: the panel just does not draw. Refetched with
   * the detail, so the assembled document appears when the swarm finishes.
   */
  const loadLandings = useCallback(
    (input: { query?: string; offset: number }) =>
      selectedId ? swarmApi.listLandings(selectedId, input) : Promise.resolve({ landings: [], next: null }),
    [selectedId],
  );

  const loadArtifacts = useCallback((swarmId: string) => {
    void swarmApi
      .listArtifacts(swarmId)
      // A failed refetch keeps the list, and the same rows keep the same
      // array, so the open artifact is never rebuilt under its reader.
      .then((rows) => setArtifacts((previous) => artifactsAfterRefetch(previous, rows)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!selectedId) {
      detailRequest.current += 1;
      setDetail(null);
      setArtifacts([]);
      return;
    }
    setTaskId(null);
    setPlannerOutputOpen(false);
    setWorkerOutput(null);
    setNode(null);
    setExpanded([]);
    setFolded([]);
    setNodeQuery("");
    setArtifacts([]);
    setOpenArtifact(null);
    rememberSwarmId(storage, projectId, selectedId);
    loadDetail(selectedId);
    loadArtifacts(selectedId);
  }, [selectedId, projectId, storage, loadDetail, loadArtifacts]);

  /*
   * A swarm is watched, not read once. Refetches are coalesced, because a
   * swarm emits an event per task it touches. An event is only a wake and the
   * detail is the snapshot, so a dropped event costs nothing, and a reconnect
   * refetches outright.
   */
  useEffect(() => {
    if (!selectedId) return;
    let timer: number | null = null;
    const refresh = () => {
      loadDetail(selectedId);
      // The strip's rings and counts come from the list, so it is refetched
      // too.
      loadSwarms();
      // And the document, which is written when the swarm finishes.
      loadArtifacts(selectedId);
    };
    const stop = swarmApi.streamSwarm(
      selectedId,
      () => {
        timer ??= window.setTimeout(() => {
          timer = null;
          refresh();
        }, 250);
      },
      refresh,
    );
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [selectedId, loadDetail, loadSwarms, loadArtifacts]);

  /*
   * The address carries the swarm and the view. Replaced rather than pushed,
   * so Back does not walk through view switches.
   */
  useEffect(() => {
    const search = boardSearch(window.location.search, { mode: "swarms", swarmId: selectedId, view });
    window.history.replaceState(null, "", `${window.location.pathname}${search}`);
  }, [selectedId, view]);

  useEffect(() => {
    if (!selectedId || !taskId) {
      setNode(null);
      return;
    }
    setNode(null);
    loadNode(selectedId, taskId);
  }, [selectedId, taskId, loadNode]);

  // A sandbox that died under its agent sends no board event, so the
  // drawer's quiet figure is refreshed by polling.
  const openTaskWorking = !!taskId && detail?.tasks.find((row) => row.id === taskId)?.status === "working";
  useEffect(() => {
    if (!selectedId || !taskId || !openTaskWorking) return;
    const timer = setInterval(() => loadNode(selectedId, taskId), WORKING_NODE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [selectedId, taskId, openTaskWorking, loadNode]);

  const [creating, setCreating] = useState(false);
  const [editingSettings, setEditingSettings] = useState(false);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Read again whenever a dialog opens: creating a swarm makes the
    // install's Swarm Planner and Swarm Worker.
    void swarmApi.listAgents()
      .then((profiles) => {
        if (!cancelled) setAgents(profiles);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => { cancelled = true; };
  }, [creating, editingSettings, agentProfiles]);
  const [reopening, setReopening] = useState(false);
  const [artifacts, setArtifacts] = useState<SwarmArtifact[]>([]);
  const [openArtifact, setOpenArtifact] = useState<string | null>(null);
  const [plannerOutputOpen, setPlannerOutputOpen] = useState(false);
  const [workerOutput, setWorkerOutput] = useState<{ runId: string; taskTitle: string } | null>(null);

  const nodeSearch = useMemo(
    () => searchSwarmNodes(detail?.tasks ?? [], view === "tree" ? nodeQuery : ""),
    [detail?.tasks, nodeQuery, view],
  );
  const model = useMemo(
    () => buildModel(detail?.tasks ?? [], {
      // Reveal matching paths temporarily, without changing the person's
      // folds.
      expanded: [...expanded, ...nodeSearch.revealIds],
      folded: folded.filter((id) => !nodeSearch.revealIds.has(id)),
      autoCollapseCompleted: detail?.swarm.status !== "done",
      now,
      // The check is presence: an empty runningTaskIds means nobody is in a
      // sandbox, and a fixture that omits the field keeps the run id on the
      // task row.
      ...(detail?.runningTaskIds
        ? {
            runningTaskIds: new Set(detail.runningTaskIds),
            agentStartedAt: new Map(Object.entries(detail.agentStartedAt ?? {})),
          }
        : {}),
    }),
    [buildModel, detail, expanded, folded, now, nodeSearch],
  );

  function act(run: () => Promise<unknown>, forTask = false) {
    setBusy(true);
    if (forTask) setTaskActionError("");
    void run()
      .then(async () => {
        setError("");
        await Promise.all([
          selectedId ? loadDetail(selectedId) : Promise.resolve(),
          loadSwarms(),
        ]);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        if (forTask) setTaskActionError(message);
      })
      .finally(() => setBusy(false));
  }

  // A list that failed to load says so and offers a retry instead of the
  // skeleton.
  if (swarms === null) {
    if (!error) return <SwarmPageSkeleton />;
    return (
      <div className="swarm-board">
        <div className="setup-prompt" role="alert">
          <span>{error}</span>
          <button
            className="btn"
            onClick={() => {
              setError("");
              loadSwarms();
            }}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const task = taskId ? detail?.tasks.find((row) => row.id === taskId) ?? null : null;
  const layoutNode = taskId ? model.byId.get(taskId) ?? null : null;

  const selectSwarm = (id: string) => {
    setCreating(false);
    setSelectedId(id);
  };
  const listedArtifacts = detail ? orderArtifacts(artifacts, detail.swarm.deliverable) : [];
  const openArtifactIndex = openArtifact ? listedArtifacts.findIndex((artifact) => artifact.id === openArtifact) : -1;

  return (
    <div className="swarm-board" ref={setBoard}>
      {switcherSlot && createPortal(
        <SwarmStrip
          swarms={swarms}
          selectedId={selectedId}
          // The switcher reads the tree this page holds, so its ring and the
          // header agree.
          completionFor={(swarm) =>
            swarm.id === selectedId && detail ? model.root.completion : swarm.completion
          }
          onSelect={selectSwarm}
          onNew={() => setCreating(true)}
        />,
        switcherSlot,
      )}

      {error && (
        <div className="setup-prompt" role="alert">
          <span>{error}</span>
          <button
            className="btn"
            onClick={() => {
              setError("");
              loadSwarms();
              if (selectedId) loadDetail(selectedId);
            }}
          >
            Retry
          </button>
        </div>
      )}

      {creating || swarms.length === 0 ? (
        <SwarmComposer
          key={projectId}
          projectId={projectId}
          agents={agents}
          surfaces={surfaces}
          swarms={swarms}
          busy={busy}
          now={now}
          repositoriesMissing={repositoriesMissing}
          onAddRepository={onAddRepository}
          onNewAgent={onNewAgent}
          onManageAgents={onManageAgents}
          onSelectSwarm={selectSwarm}
          // Only once there is a swarm to go back to.
          onCancel={swarms.length > 0 ? () => setCreating(false) : undefined}
          onCreate={async (input: NewSwarmInput) => {
            setBusy(true);
            try {
              const created = await swarmApi.createSwarm(input);
              setSelectedId(created.swarm.id);
              setCreating(false);
              // Busy until the list has the new swarm, so a second Create
              // cannot make the same swarm twice.
              await loadSwarms(created.swarm.id);
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : detail ? (
        <SwarmPage
          detail={detail}
          publish={publish?.swarmId === detail.swarm.id ? publish : null}
          model={model}
          agents={agents}
          // A phone draws the outline only; the remembered view is left as it
          // is.
          view={phone ? "outline" : view}
          onView={(next) => {
            setView(next);
            rememberSwarmView(storage, next);
          }}
          search={{ query: nodeQuery, matchIds: nodeSearch.matchIds, onChange: setNodeQuery }}
          selectedId={taskId}
          onSelect={(id) => { setTaskActionError(""); setTaskId(id); }}
          onToggleNode={(id) => {
            if (model.byId.get(id)?.collapsed) {
              setFolded((current) => current.filter((entry) => entry !== id));
              setExpanded((current) => current.includes(id) ? current : [...current, id]);
            } else {
              setExpanded((current) => current.filter((entry) => entry !== id));
              setFolded((current) => current.includes(id) ? current : [...current, id]);
            }
          }}
          surfaces={surfaces}
          busy={busy}
          artifacts={artifacts}
          /*
           * Opened in the drawer, which renders through the canvas a card's
           * artifacts use. The list route's row is the shape that canvas
           * takes.
           */
          onOpenArtifact={(artifact) => setOpenArtifact(artifact.id)}
          onOpenPlannerOutput={() => setPlannerOutputOpen(true)}
          actions={{
            onPause: () => selectedId && act(() => swarmApi.pauseSwarm(selectedId)),
            onResume: () => selectedId && act(() => swarmApi.resumeSwarm(selectedId)),
            onRetryPlanner: () => selectedId && act(() => swarmApi.retryPlanner(selectedId)),
            onStop: () => selectedId && act(() => swarmApi.stopSwarm(selectedId)),
            onReleaseBranch: () => selectedId && act(() => swarmApi.releaseSwarmBranch(selectedId)),
            onRetryLanding: (taskId) => selectedId && act(() => swarmApi.retryLanding(selectedId, taskId), true),
            onPublish: (mode) => {
              if (!selectedId) return;
              const swarmId = selectedId;
              setPublish({ swarmId, inFlight: mode, outcome: null });
              act(async () => {
                try {
                  setPublish({ swarmId, inFlight: null, outcome: await swarmApi.publishSwarm(swarmId, mode) });
                } catch (err) {
                  setPublish(null);
                  await loadDetail(swarmId).catch(() => {});
                  throw err;
                }
              });
            },
            onLoadLandings: loadLandings,
            onReopen: () => setReopening(true),
            onDelete: () => selectedId && setDeleting({ id: selectedId, name: detail.swarm.name }),
            onArchive: () => selectedId && act(() => swarmApi.archiveSwarm(selectedId)),
            onRestore: () => selectedId && act(() => swarmApi.restoreSwarm(selectedId)),
            onWorkers: (workers) => selectedId && act(() => swarmApi.setWorkers(selectedId, workers)),
            onSettings: () => setEditingSettings(true),
            onAnswer: (questionId, text) =>
              selectedId && act(() => swarmApi.answerQuestion(selectedId, questionId, text)),
          }}
        />
      ) : (
        <SwarmPageSkeleton />
      )}

      {task && layoutNode && (
        <SwarmNodeDrawer
          /*
           * One drawer instance per node: the drawer holds unsaved drafts,
           * and a reused instance would save one node's text onto another.
           */
          key={task.id}
          task={task}
          node={layoutNode}
          {...(node?.taskId === task.id ? { detail: node } : {})}
          busy={busy}
          actionError={taskActionError}
          swarmStatus={detail?.swarm.status}
          startBlocker={detail ? leafStartBlocker(task, detail.tasks, detail.swarm) : null}
          related={relatedTasks(task, detail?.tasks ?? [])}
          onOpenTask={(id) => { setTaskActionError(""); setTaskId(id); }}
          onClose={() => { setTaskActionError(""); setTaskId(null); }}
          // act reloads the detail, so the rings above the node move.
          onMarkDone={(id) => selectedId && act(() => swarmApi.markTaskDone(selectedId, id), true)}
          agents={agents}
          onRetry={(id) => selectedId && act(() => swarmApi.retryTask(selectedId, id), true)}
          onRetryLanding={(id) => selectedId && act(() => swarmApi.retryLanding(selectedId, id), true)}
          onStartOver={(id) => selectedId && act(() => swarmApi.startTaskOver(selectedId, id), true)}
          onFixForward={(id, reason) => selectedId && act(() => swarmApi.retryTask(selectedId, id, reason), true)}
          onOpenRun={(runId) => {
            setWorkerOutput({ runId, taskTitle: task.title });
            setTaskId(null);
          }}
          onCancel={(id) => selectedId && act(() => swarmApi.cancelTask(selectedId, id), true)}
          onSplit={(id, children) => selectedId && act(() => swarmApi.splitTask(selectedId, id, children), true)}
          onAddTask={(parentId, task) => selectedId && act(() => swarmApi.addTask(selectedId, parentId, task), true)}
          onReassign={(id, agentProfileId) =>
            selectedId && act(() => swarmApi.reassignTask(selectedId, id, agentProfileId), true)
          }
          onEdit={(id, edit) => selectedId && act(() => swarmApi.editTask(selectedId, id, edit), true)}
          onMessage={(id, text) => selectedId ? swarmApi.messageTask(selectedId, id, text) : Promise.resolve({ live: false })}
          onStopWorker={(id) => selectedId && act(() => swarmApi.stopTaskWorker(selectedId, id), true)}
          transcript={task.assignedRunId || node?.runs?.[0]?.id
            ? (onActivity, sentCount) => <SwarmRunOutput client={client} runId={task.assignedRunId ?? node!.runs![0]!.id} agentName="Worker agent" onActivity={onActivity} sentCount={sentCount} />
            : undefined}
        />
      )}

      {workerOutput && (
        <SwarmWorkerOutputDrawer
          client={client}
          runId={workerOutput.runId}
          taskTitle={workerOutput.taskTitle}
          onClose={() => setWorkerOutput(null)}
        />
      )}

      {plannerOutputOpen && selectedId && detail?.plannerRun && (
        <SwarmRunOutputDrawer
          client={client}
          api={swarmApi}
          swarmId={selectedId}
          swarmStatus={detail.swarm.status}
          key={selectedId}
          runId={detail.plannerRun.id}
          plannerRuns={detail.plannerRuns}
          runStatus={detail.plannerRun.status}
          runError={detail.plannerRun.error}
          agentName={detail.plannerRun.agent?.name ?? "Planner agent"}
          canRetry={detail.swarm.status === "planning" && !detail.tasks.some((task) => task.nodeType === "leaf" && task.status !== "cancelled")}
          busy={busy}
          onRetry={() => { setPlannerOutputOpen(false); act(() => swarmApi.retryPlanner(selectedId)); }}
          onStop={() => act(() => swarmApi.stopPlanner(selectedId))}
          onMessageSent={() => {
            loadDetail(selectedId);
            loadSwarms();
          }}
          onClose={() => setPlannerOutputOpen(false)}
        />
      )}

      {openArtifactIndex >= 0 && detail && (
        <Suspense fallback={null}>
          <SwarmArtifactDrawer
            client={client}
            artifacts={listedArtifacts}
            index={openArtifactIndex}
            tasks={detail.tasks}
            now={now}
            onIndex={(at) => setOpenArtifact(listedArtifacts[at]?.id ?? null)}
            onClose={() => setOpenArtifact(null)}
          />
        </Suspense>
      )}

      {editingSettings && detail && selectedId && (
        <SwarmSettingsDialog
          swarm={detail.swarm}
          agents={agents}
          busy={busy}
          onClose={() => setEditingSettings(false)}
          onSave={async (change) => {
            setBusy(true);
            try {
              await swarmApi.updateSettings(selectedId, change);
              setEditingSettings(false);
              loadDetail(selectedId);
              setError("");
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {reopening && detail && selectedId && (
        <ReopenDialog
          swarm={detail.swarm}
          pullRequests={detail.pullRequests}
          landings={detail.landings}
          busy={busy}
          onClose={() => setReopening(false)}
          onReopen={(input) => {
            setBusy(true);
            void swarmApi
              .reopenSwarm(selectedId, input)
              .then(() => {
                setReopening(false);
                // The follow up node is new, so the detail is reloaded.
                loadDetail(selectedId);
                loadSwarms();
                setError("");
              })
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setBusy(false));
          }}
        />
      )}

      {deleting && (
        <DeleteSwarmDialog
          name={deleting.name}
          onClose={() => setDeleting(null)}
          onDelete={async () => {
            await swarmApi.deleteSwarm(deleting.id);
            setSelectedId(null);
            setDetail(null);
            loadSwarms();
          }}
        />
      )}
    </div>
  );
}

export function relatedTasks(
  task: SwarmTask,
  tasks: SwarmTask[],
): { replaces?: { id: string; title: string }; replacedBy?: { id: string; title: string } } {
  const find = (id: unknown) => {
    const other = typeof id === "string" ? tasks.find((candidate) => candidate.id === id) : undefined;
    return other ? { id: other.id, title: other.title } : undefined;
  };
  const replaces = find(task.flags.replaces);
  const replacedBy = find(task.flags.replacedBy);
  return { ...(replaces ? { replaces } : {}), ...(replacedBy ? { replacedBy } : {}) };
}
