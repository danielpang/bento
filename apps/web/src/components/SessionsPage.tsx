import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { AgentProfile, BentoClient, ProjectSession } from "@bento/api-client";
import { AgentMark, harnessName } from "./AgentMark.js";
import { runDot, runTime, runWords } from "./AgentSession.js";
import { useToast } from "./Toasts.js";
import { SessionPageSkeleton, SessionsListSkeleton } from "./Skeleton.js";
import { SessionComposer } from "./SessionComposer.js";
import {
  SESSIONS_LIST_DEFAULT,
  SESSIONS_LIST_MAX,
  SESSIONS_LIST_MIN,
  SESSIONS_LIST_STEP,
  clampListWidth,
  saveListWidth,
  savedListWidth,
} from "../sessions-split.js";

// The same lazy chunk the /session route loads.
const SessionPage = lazy(() => import("./SessionPage.js").then((m) => ({ default: m.SessionPage })));

/**
 * The sessions tab: every conversation in the active project, one row per
 * card, newest activity first. With room for two panes a row opens the
 * conversation beside the list; on a phone it navigates to the session's own
 * page.
 */
export function SessionsPage({
  client,
  projectId,
  profiles,
  archiveOnly = false,
}: {
  client: BentoClient;
  projectId: string | null;
  profiles: AgentProfile[];
  archiveOnly?: boolean;
}) {
  const toast = useToast();
  const [sessions, setSessions] = useState<ProjectSession[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const archived = archiveOnly || showArchive;
  const [archivedCount, setArchivedCount] = useState(0);
  const [restoring, setRestoring] = useState<string | null>(null);
  /** Not in the address on purpose: /session is what deep links open. */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Bumped by the board stream so the open pane refetches off this subscription. */
  const [boardTick, setBoardTick] = useState(0);
  /** The composer for a new session, in the pane. Exclusive with `selectedId`. */
  const [composing, setComposing] = useState(false);
  const [listWidth, setListWidth] = useState(savedListWidth);
  const screenRef = useRef<HTMLDivElement>(null);
  // Through a ref: useToast without a ToastHost returns a fresh object per
  // render, which in refresh's dependencies would loop the load effect.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  /** The newest request wins over a slow response for a previous project. */
  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    // No project yet means still resolving, not "no sessions".
    if (!projectId) return;
    const seq = ++requestSeq.current;
    try {
      const list = await client.listSessions(projectId, archived);
      if (seq !== requestSeq.current) return;
      setSessions(list.sessions);
      setArchivedCount(list.archivedCount ?? 0);
      setLoadFailed(false);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      toastRef.current.fail(err);
      setLoadFailed(true);
    }
  }, [client, projectId, archived]);

  const refreshCurrent = useRef(refresh);
  refreshCurrent.current = refresh;

  async function restore(featureId: string) {
    setRestoring(featureId);
    try {
      await client.restoreSession(featureId);
      await refreshCurrent.current();
    } catch (err) {
      toast.fail(err);
    } finally {
      setRestoring(null);
    }
  }

  // A project or archive-view switch clears the old rows and open conversation.
  useEffect(() => {
    setSessions(null);
    setLoadFailed(false);
    setSelectedId(null);
    void refresh();
  }, [refresh]);

  // Run state changes arrive on the project's board stream. run_output moves
  // nothing this list shows, so it does not refetch. Events during a
  // reconnect are lost, so resync.
  useEffect(() => {
    if (!projectId) return;
    let timer: number | null = null;
    const schedule = () => {
      timer ??= window.setTimeout(() => {
        timer = null;
        void refresh();
        // The open conversation rides this too, so one stream serves both
        // panes.
        setBoardTick((n) => n + 1);
      }, 250);
    };
    const stop = client.streamBoard(
      projectId,
      (event) => {
        if ((event as { type?: string }).type === "run_output") return;
        schedule();
      },
      schedule,
    );
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [client, projectId, refresh]);

  /** Back closes the pane: opening pushes one history entry, switching none. */
  useEffect(() => {
    const onPop = () => {
      setSelectedId(null);
      setComposing(false);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const paneOpen = selectedId !== null || composing;

  const openSession = (featureId: string) => {
    if (!paneOpen) window.history.pushState({ bentoSessionSplit: true }, "");
    setComposing(false);
    setSelectedId(featureId);
  };

  const openComposer = () => {
    if (!paneOpen) window.history.pushState({ bentoSessionSplit: true }, "");
    setSelectedId(null);
    setComposing(true);
  };

  const closePane = () => {
    // Through history when history opened it, so the entry leaves with the
    // pane.
    if ((window.history.state as { bentoSessionSplit?: boolean } | null)?.bentoSessionSplit) {
      window.history.back();
      return;
    }
    setSelectedId(null);
    setComposing(false);
  };

  /**
   * Whether there is room for two panes, asked of CSS: styles.css sets
   * --split on .sessions-screen and clears it in the media query that hides
   * the list, so the breakpoint has one home.
   */
  const splitFits = (): boolean => {
    const el = screenRef.current;
    if (!el) return false;
    return getComputedStyle(el).getPropertyValue("--split").trim() === "1";
  };

  /**
   * A session the composer just started: shown in the pane where there is
   * room, on its own page otherwise. The page replaces the history entry, so
   * Back skips the spent composer.
   */
  const sessionStarted = (featureId: string) => {
    void refresh();
    if (!splitFits()) {
      window.location.replace(`/session/${featureId}`);
      return;
    }
    if (paneOpen) {
      setComposing(false);
      setSelectedId(featureId);
    } else {
      openSession(featureId);
    }
  };

  const newest = sessions?.[0]?.latestRun;
  const recentProfile =
    newest?.agentCli && newest.agentModel
      ? { cli: newest.agentCli, model: newest.agentModel }
      : profiles.find((p) => p.id === newest?.agentProfileId);

  // Only a first load with nothing to show becomes an error screen; a failed
  // resync keeps the rows on screen.
  if (loadFailed && sessions === null) {
    return (
      <div className="sessions-screen">
        <p className="error">Could not load sessions.</p>
        <p className="muted">Check that the server is reachable and that you are signed in.</p>
        <button className="btn" onClick={() => void refresh()}>
          Retry
        </button>
      </div>
    );
  }

  /* No conversations yet: the composer is the screen. */
  if (!archived && archivedCount === 0 && sessions?.length === 0 && projectId && selectedId === null) {
    return (
      <div className="sessions-screen sessions-screen-compose" ref={screenRef}>
        <SessionComposer
          client={client}
          projectId={projectId}
          onStarted={sessionStarted}
          footer={
            <>
              Or start an agent from a card on the <a href="/">board</a>.
            </>
          }
        />
      </div>
    );
  }

  return (
    <div
      className="sessions-screen"
      data-split={paneOpen ? "" : undefined}
      ref={screenRef}
      style={{ "--sessions-list-width": `${listWidth}px` } as CSSProperties}
    >
      <div className="sessions-pane">
        <header className="surface-heading">
          <div>
            <h1>{archived ? "Archived sessions" : "Sessions"}</h1>
          </div>
          <div className="surface-heading-actions">
            {sessions && <span className="surface-count">{sessions.length} conversations</span>}
            {archiveOnly ? (
              <a className="btn btn-ghost" href="/sessions">Back to Sessions</a>
            ) : (archived || archivedCount > 0) && (
              <button className="btn btn-ghost" aria-pressed={archived} disabled={restoring !== null}
                onClick={() => {
                  if (paneOpen) closePane();
                  setSessions(null);
                  setShowArchive(!archived);
                }}>
                Archived ({archivedCount})
              </button>
            )}
            {projectId && !archived && (
              <button
                className="btn btn-primary"
                aria-label="New session"
                aria-pressed={composing}
                onClick={openComposer}
              >
                New
              </button>
            )}
          </div>
        </header>
        {sessions === null && <SessionsListSkeleton />}
        {sessions?.length === 0 && <p className="muted">{archived ? "No archived sessions." : "No active sessions."}</p>}
        {sessions && sessions.length > 0 && (
          <div className="sessions-list">
            {sessions.map((session) => {
              const run = session.latestRun;
              const profile = profiles.find((p) => p.id === run.agentProfileId);
              const agent = run.agentName ?? profile?.name ?? "agent";
              // The coding agent, not the profile's name.
              const cli = run.agentCli ?? profile?.cli ?? null;
              const card = (
                <a
                  key={session.featureId}
                  className="session-card"
                  href={`/session/${session.featureId}`}
                  aria-current={selectedId === session.featureId ? "true" : undefined}
                  data-selected={selectedId === session.featureId ? "" : undefined}
                  onClick={(e) => {
                    // Modified clicks keep their browser meaning.
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                    // Without room for two panes, the href navigates.
                    if (!splitFits()) return;
                    e.preventDefault();
                    openSession(session.featureId);
                  }}
                >
                  <span className="session-avatar" aria-hidden="true">
                    {cli ? <AgentMark cli={cli} decorative /> : initialsOf(agent)}
                  </span>
                  <span className="session-card-main">
                    <span className="session-card-top">
                      <span className="session-card-title">{session.title}</span>
                      <span className="session-card-time">{runTime(run.queuedAt)}</span>
                    </span>
                    <span className="session-card-sub">
                      <span className="dot" data-state={runDot(run.status)} />
                      <span className="session-card-status">
                        {cli ? harnessName(cli) : agent} {runWords(run.status)}
                      </span>
                      <span
                        className="session-card-tail"
                        // Unlike the topbar's spend chip, this leaves out
                        // judge runs, and several tools report no cost, so
                        // the title says so.
                        title="This conversation's agent runs. Judge runs are not counted, and runs that report no cost are missing from the total, so it is a floor, not a total."
                      >
                        {session.runCount === 1 ? "1 run" : `${session.runCount} runs`}
                        {session.totalCostUsd !== null ? ` · $${session.totalCostUsd.toFixed(2)}` : ""}
                      </span>
                    </span>
                  </span>
                </a>
              );
              return archived ? (
                <div className="session-archive-row" key={session.featureId}>
                  {card}
                  <button className="btn btn-ghost" type="button" aria-label={`Restore ${session.title}`}
                    disabled={restoring !== null} onClick={() => void restore(session.featureId)}>
                    {restoring === session.featureId ? "Restoring…" : "Restore"}
                  </button>
                </div>
              ) : card;
            })}
          </div>
        )}
      </div>
      {paneOpen && (
        <ListResizeHandle
          width={listWidth}
          screen={screenRef}
          onWidth={setListWidth}
          onDone={(width) => saveListWidth(width)}
        />
      )}
      {selectedId !== null && (
        // Keyed so switching conversations starts the pane fresh.
        <div className="sessions-detail" key={selectedId}>
          <Suspense fallback={<SessionPageSkeleton />}>
            <SessionPage
              client={client}
              featureId={selectedId}
              onClose={closePane}
              refreshSignal={boardTick}
            />
          </Suspense>
        </div>
      )}
      {composing && projectId && (
        <div className="sessions-detail">
          <SessionComposer
            client={client}
            projectId={projectId}
            {...(recentProfile ? { recentProfile } : {})}
            onCancel={closePane}
            onStarted={sessionStarted}
          />
        </div>
      )}
    </div>
  );
}

/** Drag, arrows, Home and End resize; double click resets. Saved on release. */
function ListResizeHandle({
  width,
  screen,
  onWidth,
  onDone,
}: {
  width: number;
  screen: RefObject<HTMLDivElement | null>;
  onWidth: (width: number) => void;
  onDone: (width: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const origin = useRef(0);
  const latest = useRef(width);
  latest.current = width;

  const screenWidth = () => screen.current?.getBoundingClientRect().width ?? window.innerWidth;
  const listLeft = () => {
    const pane = screen.current?.querySelector<HTMLElement>(".sessions-pane");
    return pane?.getBoundingClientRect().left ?? 0;
  };
  const set = (next: number) => {
    const clamped = clampListWidth(next, screenWidth());
    latest.current = clamped;
    onWidth(clamped);
    return clamped;
  };

  return (
    <div
      className="sessions-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the conversation list"
      aria-valuemin={SESSIONS_LIST_MIN}
      aria-valuemax={SESSIONS_LIST_MAX}
      aria-valuenow={width}
      title="Drag to resize. Double click to reset."
      tabIndex={0}
      data-dragging={dragging ? "" : undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        origin.current = listLeft();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (!dragging) return;
        set(event.clientX - origin.current);
      }}
      onPointerUp={(event) => {
        if (!dragging) return;
        event.currentTarget.releasePointerCapture(event.pointerId);
        setDragging(false);
        onDone(latest.current);
      }}
      onPointerCancel={() => {
        if (!dragging) return;
        setDragging(false);
        onDone(latest.current);
      }}
      onDoubleClick={() => onDone(set(SESSIONS_LIST_DEFAULT))}
      onKeyDown={(event) => {
        const step = event.shiftKey ? SESSIONS_LIST_STEP * 4 : SESSIONS_LIST_STEP;
        let next: number | null = null;
        if (event.key === "ArrowLeft") next = width - step;
        else if (event.key === "ArrowRight") next = width + step;
        else if (event.key === "Home") next = SESSIONS_LIST_MIN;
        else if (event.key === "End") next = SESSIONS_LIST_MAX;
        if (next === null) return;
        event.preventDefault();
        onDone(set(next));
      }}
    />
  );
}

function initialsOf(name: string): string {
  return (
    name
      .split(/\s+/)
      .map((word) => word[0])
      .filter(Boolean)
      .slice(0, 2)
      .join("")
      .toUpperCase() || "A"
  );
}
