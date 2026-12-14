import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentProfile, Feature, FeatureSpend, ProjectSession, Stage } from "@bento/api-client";
import { childBadgeLabel, childStatsFrom, childTone, relatedRootId, type ChildStats } from "@bento/core";
import { useBetaTesters } from "../beta.js";
import { LaneAgentMenu } from "./LaneAgentMenu.js";
import { formatCardSpend } from "./spend-format.js";
import { isSessionCard } from "./ui.js";
import { attentionLabel, readBoardFocus, workGroup, type BoardFocus, type WorkGroup } from "../board-focus.js";
import { showBoardMascots } from "../board-mascots.js";
import { BoardMascots } from "./BoardMascots.js";

/** Read once: a page is not re-rendered when the setting changes. */
const REDUCED_MOTION =
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Puts every card that changed position back where it was with a transform,
 * then animates to none, so a stage change reads as travel. Positions are
 * measured against the board's content, not the viewport, so scrolling a lane
 * is not a move.
 */
function useCardTravel(board: React.RefObject<HTMLDivElement | null>, deps: unknown) {
  const previous = useRef(new Map<string, { x: number; y: number }>());

  useLayoutEffect(() => {
    const root = board.current;
    if (!root) return;
    const boardBox = root.getBoundingClientRect();
    const now = new Map<string, { x: number; y: number }>();

    for (const el of root.querySelectorAll<HTMLElement>("[data-feature]")) {
      const id = el.dataset.feature!;
      const box = el.getBoundingClientRect();
      const laneScroll = el.closest<HTMLElement>(".lane-cards")?.scrollTop ?? 0;
      const at = {
        x: box.left - boardBox.left + root.scrollLeft,
        y: box.top - boardBox.top + laneScroll,
      };
      now.set(id, at);

      const was = previous.current.get(id);
      if (!was || REDUCED_MOTION) continue;
      const dx = was.x - at.x;
      const dy = was.y - at.y;
      // Sub-pixel drift is not a move.
      if (Math.abs(dx) < 4 && Math.abs(dy) < 4) continue;

      // The mount fade would otherwise play on top of the travel.
      el.style.animation = "none";
      el.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
        { duration: 260, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      ).finished.finally(() => {
        el.style.animation = "";
      });
    }

    previous.current = now;
  }, [board, deps]);
}

/** offsetLeft and offsetTop ignore the travel animation's transform. */
function layoutOffset(el: HTMLElement): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y };
}

function drawerReserve(board: HTMLElement): number {
  if (!board.hasAttribute("data-drawer-open")) return 0;
  const panel = document.querySelector<HTMLElement>(".feature-drawer");
  if (panel && getComputedStyle(panel).position === "static") return 0;
  // Older WebKit can return the unresolved calc() for scroll-padding, and the
  // recalc may not have happened yet, so the docked panel is the cross-check.
  const declared = parseFloat(getComputedStyle(board).scrollPaddingRight);
  if (Number.isFinite(declared) && declared > 0) return declared;
  const drawer = document.querySelector<HTMLElement>(".drawer");
  if (drawer) {
    const box = drawer.getBoundingClientRect();
    // Docked on the right only: on small screens it is a bottom sheet.
    return box.top === 0 ? box.width + 24 : 0;
  }
  // The panel's code is still arriving: fall back to the rule the CSS
  // declares for the side-panel layout.
  return window.innerWidth > 720 ? Math.min(560, window.innerWidth) + 24 : 0;
}

/** Time constant of the reveal's approach. */
const REVEAL_EASE_MS = 55;
/** The drawer's padding can lag its attribute, so the reveal retries. */
const REVEAL_GIVE_UP_MS = 800;

/** Latest reveal per card wins, so a retarget never fights itself. */
const revealRuns = new WeakMap<HTMLElement, number>();

function approach(scroller: HTMLElement, prop: "scrollLeft" | "scrollTop", target: number, step: number): boolean {
  const gap = target - scroller[prop];
  if (Math.abs(gap) < 0.5) return true;
  const next = step === 1 ? target : scroller[prop] + gap * step;
  scroller[prop] = Math.abs(target - next) < 0.5 ? target : next;
  return false;
}

/**
 * Brings a selected card out from under the drawer. The scroll is rewritten
 * every frame until it holds, because scrollIntoView ignores scroll-padding
 * in WebKit, smooth scrollBy fails on iPad overflow containers, and the
 * drawer's padding lands late.
 */
function revealCard(card: HTMLElement) {
  const run = (revealRuns.get(card) ?? 0) + 1;
  revealRuns.set(card, run);
  const t0 = performance.now();

  const board = card.closest<HTMLElement>(".board");
  const yieldToGesture = () => revealRuns.set(card, run + 1);
  board?.addEventListener("wheel", yieldToGesture, { passive: true, once: true });
  board?.addEventListener("touchstart", yieldToGesture, { passive: true, once: true });

  let prev = t0;
  const tick = (now: number) => {
    if (revealRuns.get(card) !== run) return;
    const step = REDUCED_MOTION ? 1 : 1 - Math.exp(-(now - prev) / REVEAL_EASE_MS);
    prev = now;
    let settled = true;

    if (board) {
      const reserve = drawerReserve(board);
      const cardX = layoutOffset(card).x - layoutOffset(board).x;
      const visible = board.clientWidth - reserve;
      let target = board.scrollLeft;
      if (cardX + card.offsetWidth - target > visible) target = cardX + card.offsetWidth - visible;
      else if (cardX - target < 0) target = cardX;
      target = Math.max(0, Math.min(target, board.scrollWidth - board.clientWidth));
      settled = approach(board, "scrollLeft", target, step) && settled;
    }

    // Up and down: each lane scrolls its own cards.
    const laneCards = card.closest<HTMLElement>(".lane-cards") ?? (board?.classList.contains("work-list") ? board : null);
    if (laneCards) {
      const cardY = layoutOffset(card).y - layoutOffset(laneCards).y;
      let target = laneCards.scrollTop;
      if (cardY + card.offsetHeight - target > laneCards.clientHeight)
        target = cardY + card.offsetHeight - laneCards.clientHeight;
      else if (cardY - target < 0) target = cardY;
      target = Math.max(0, Math.min(target, laneCards.scrollHeight - laneCards.clientHeight));
      settled = approach(laneCards, "scrollTop", target, step) && settled;
    }

    if (!settled && now - t0 < REVEAL_GIVE_UP_MS) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export type CardState = "idle" | "running" | "succeeded" | "failed" | "gated" | "done" | "cancelled";

export interface CardPulse {
  ticks: string[];
}

interface BoardProps {
  stages: Stage[];
  features: Feature[];
  profiles: AgentProfile[];
  runStatusByFeature: Record<string, string | undefined>;
  lastOutputByFeature: Record<string, string | undefined>;
  pulses: Record<string, CardPulse | undefined>;
  selectedId: string | null;
  onSelect: (featureId: string) => void;
  /** Null means the backlog. */
  onMove: (featureId: string, stageId: string | null) => void;
  onFinish: (featureId: string) => void;
  onNewCard: () => void;
  /** Null means start runs by hand. */
  onAssignAgent: (stageId: string, profileId: string | null) => Promise<void>;
  onEditAgent: (profileId: string) => void;
  onNewAgent: () => void;
  drawerOpen: boolean;
  /** Per-card spend from the same usage payload the topbar chip reads. */
  spendByFeature?: Record<string, FeatureSpend>;
  /** The search text. The board filters, so callers keep the full list. */
  query?: string;
  onClearQuery?: () => void;
  onFocusedReviewChange?: (focused: boolean) => void;
  view?: "board" | "list";
  sessions?: ProjectSession[];
  /** False until known, so the mascots never show and then vanish. */
  mascots?: boolean;
  onDismissMascots?: () => void;
}

function isFinished(feature: Feature): boolean {
  return feature.status === "done" || feature.status === "cancelled";
}

/**
 * Whether a card answers a search, by title or description. Every
 * whitespace-separated term must match, tried against the text as written and
 * with punctuation removed, so "eng441" and "eng 441" find "ENG-441".
 */
export function matchesQuery(feature: Pick<Feature, "title" | "description">, query: string): boolean {
  /*
   * A term with no letters or digits is dropped: matched literally a stray
   * "-" filters to hyphenated titles, and squashed to "" it matches
   * everything.
   */
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => /[a-z0-9]/.test(term));
  if (terms.length === 0) return true;
  const text = `${feature.title} ${feature.description ?? ""}`.toLowerCase();
  const squashed = text.replace(/[^a-z0-9]+/g, "");
  return terms.every((term) => text.includes(term) || squashed.includes(term.replace(/[^a-z0-9]+/g, "")));
}

/**
 * Which lane is about to receive a card. A run finishing on an automatic
 * stage queues the evaluation that moves the card, so the next lane's header
 * breathes in the gate hue until it passes or fails.
 */
function useExpectedArrivals(
  stages: Stage[],
  features: Feature[],
  runStatusByFeature: Record<string, string | undefined>,
): Set<string> {
  const [expecting, setExpecting] = useState<Set<string>>(new Set());
  const seen = useRef(new Map<string, string | undefined>());

  useEffect(() => {
    if (REDUCED_MOTION) return;
    const arriving: string[] = [];
    for (const feature of features) {
      const status = runStatusByFeature[feature.id];
      const before = seen.current.get(feature.id);
      seen.current.set(feature.id, status);
      if (before === status || status !== "succeeded") continue;
      const index = stages.findIndex((s) => s.id === feature.currentStageId);
      const stage = stages[index];
      const next = stages[index + 1];
      if (stage?.gateType !== "auto") continue;
      // Past the last stage, what is pending is the card finishing, so the
      // Done lane expects it.
      arriving.push(next ? next.id : DONE_LANE);
    }
    if (arriving.length === 0) return;
    setExpecting((current) => new Set([...current, ...arriving]));
    const timer = setTimeout(
      () => setExpecting((current) => new Set([...current].filter((id) => !arriving.includes(id)))),
      1400,
    );
    return () => clearTimeout(timer);
  }, [stages, features, runStatusByFeature]);

  return expecting;
}

/** Not a stage id: done is a status, and the card keeps its stage. */
const DONE_LANE = "done";

/*
 * Which lane a card is in, defined once: the delete's focus rule walks the
 * same order the board draws.
 */
const inBacklog = (feature: Feature) => !feature.currentStageId && !isFinished(feature);
const inLane = (feature: Feature, stageId: string) => feature.currentStageId === stageId && !isFinished(feature);

/**
 * Where focus goes when a card is deleted: the card that took its place in
 * board order, or the one before it. Null means no cards are left. Without
 * it, Modal restores focus to a button that no longer exists.
 */
export function neighbourCardId(features: Feature[], stages: Stage[], deletedId: string): string | null {
  const order = [
    ...features.filter(inBacklog),
    ...stages.flatMap((stage) => features.filter((f) => inLane(f, stage.id))),
    ...features.filter(isFinished),
  ].map((f) => f.id);
  const index = order.indexOf(deletedId);
  if (index < 0) return null;
  return order[index + 1] ?? order[index - 1] ?? null;
}

export function Board({
  stages,
  features,
  profiles,
  runStatusByFeature,
  lastOutputByFeature,
  pulses,
  selectedId,
  onSelect,
  onMove,
  onFinish,
  onNewCard,
  onAssignAgent,
  onEditAgent,
  onNewAgent,
  drawerOpen,
  spendByFeature = {},
  query = "",
  onClearQuery,
  onFocusedReviewChange,
  view = "board",
  sessions = [],
  mascots: keepMascots = false,
  onDismissMascots = () => {},
}: BoardProps) {
  /** Groups are beta: badge and ring only for people on the beta flag. */
  const showGroups = useBetaTesters();
  const [focus, setFocus] = useState<BoardFocus>(() => {
    try { return readBoardFocus(localStorage.getItem("bento.board.focus")); } catch { return "all"; }
  });
  const sessionByFeature = useMemo(() => new Map(sessions.map((session) => [session.featureId, session])), [sessions]);
  const activeFocus = showGroups ? focus : "all";
  const focusedReview = showGroups && (activeFocus !== "all" || view === "list") && drawerOpen;
  useEffect(() => { onFocusedReviewChange?.(focusedReview); }, [focusedReview, onFocusedReviewChange]);
  const listView = showGroups && (view === "list" || focusedReview);
  const chooseFocus = (next: BoardFocus) => {
    setFocus(next);
    try { localStorage.setItem("bento.board.focus", next); } catch { /* Storage is optional. */ }
  };
  const searching = query.trim().length > 0;
  const matching = useMemo(() => features.filter((f) => !searching || matchesQuery(f, query)), [features, query, searching]);
  const shown = useMemo(
    () => matching.filter((f) => activeFocus === "all" || workGroup(f, runStatusByFeature[f.id]) === activeFocus),
    [matching, activeFocus, runStatusByFeature],
  );
  const previousSelection = useRef<string | null>(null);
  useEffect(() => {
    if (previousSelection.current === selectedId) return;
    previousSelection.current = selectedId;
    if (!showGroups || !selectedId || !features.some((f) => f.id === selectedId) || shown.some((f) => f.id === selectedId)) return;
    // Explicit navigation wins over a filter.
    setFocus("all");
    try { localStorage.setItem("bento.board.focus", "all"); } catch { /* Storage is optional. */ }
    onClearQuery?.();
  }, [selectedId, showGroups, features, shown, onClearQuery]);
  /**
   * Which cards were split, and how their parts are doing. Derived from the
   * board's own cards, and counted over every card, not only the ones a
   * search left visible.
   */
  const childStats = useMemo(() => {
    const stats = new Map<string, ChildStats>();
    if (!showGroups) return stats;
    const parents = new Set(features.map((f) => f.parentId).filter((id): id is string => Boolean(id)));
    for (const parentId of parents) stats.set(parentId, childStatsFrom(parentId, features, runStatusByFeature));
    return stats;
  }, [features, runStatusByFeature, showGroups]);
  /** The selected card's group is ringed and everything else dims. */
  const relatedIds = useMemo(() => {
    if (!showGroups || !selectedId) return null;
    const card = features.find((f) => f.id === selectedId);
    if (!card) return null;
    const rootId = relatedRootId(card, features);
    const group = features.filter((f) => f.id === rootId || f.parentId === rootId);
    // A card with no parent and no parts is not a group.
    return group.length > 1 ? new Set(group.map((f) => f.id)) : null;
  }, [features, selectedId, showGroups]);
  /** Finished cards move to the Done lane but keep their stage for reopening. */
  const finished = shown.filter(isFinished);
  const backlog = shown.filter(inBacklog);
  /** Board state: dragleave fires unreliably across child elements. */
  const [dropLane, setDropLane] = useState<string | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  /*
   * Status is part of the key: a card marked done moves to the Done lane
   * without its stage changing.
   */
  useCardTravel(
    boardRef,
    features.map((f) => `${f.id}:${f.currentStageId ?? ""}:${isFinished(f) ? "done" : ""}`).join(","),
  );
  const expecting = useExpectedArrivals(stages, features, runStatusByFeature);

  useEffect(() => {
    if (!showGroups) return;
    const navigate = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (!(event.target instanceof HTMLElement) || event.target.closest("input, textarea, select, [contenteditable=true], [role=menu], [role=tablist], [data-portal-layer]")) return;
      if (document.querySelector("[role=dialog]:not(.feature-drawer)")) return;
      if (event.key !== "j" && event.key !== "k") return;
      const cards = Array.from(boardRef.current?.querySelectorAll<HTMLButtonElement>("[data-feature]") ?? []);
      if (!cards.length) return;
      const index = cards.findIndex((el) => el.dataset.feature === selectedId);
      const next = cards[index < 0 ? 0 : Math.max(0, Math.min(cards.length - 1, index + (event.key === "j" ? 1 : -1)))];
      if (!next) return;
      event.preventDefault();
      onSelect(next.dataset.feature!);
      next.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", navigate);
    return () => document.removeEventListener("keydown", navigate);
  }, [showGroups, selectedId, onSelect]);

  /** Key and drop action are separate: the Done lane finishes, not moves. */
  const laneDropProps = (laneKey: string, drop: (featureId: string) => void) => ({
    over: dropLane === laneKey,
    onDragOver: (e: React.DragEvent) => {
      // Only card drags are accepted; without this the browser refuses the
      // drop.
      if (!e.dataTransfer.types.includes("application/x-bento-feature")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDropLane(laneKey);
    },
    onDragLeave: (e: React.DragEvent) => {
      // Ignore leave events fired by moving over the lane's children.
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDropLane((current) => (current === laneKey ? null : current));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropLane(null);
      const featureId = e.dataTransfer.getData("application/x-bento-feature");
      if (featureId) drop(featureId);
    },
  });

  const card = (feature: Feature) => (
    <Card
      key={feature.id}
      feature={feature}
      state={cardState(feature, runStatusByFeature[feature.id])}
      runStatus={runStatusByFeature[feature.id]}
      lastOutput={lastOutputByFeature[feature.id]}
      pulse={pulses[feature.id]}
      spend={spendByFeature[feature.id]}
      selected={feature.id === selectedId}
      onSelect={onSelect}
      childStats={childStats.get(feature.id)}
      inGroup={relatedIds?.has(feature.id) ?? false}
      session={view === "list" ? sessionByFeature.get(feature.id) : undefined}
      agentName={profiles.find((p) => p.id === sessionByFeature.get(feature.id)?.latestRun.agentProfileId)?.name}
      attentionLabel={showGroups ? attentionLabel(feature, runStatusByFeature[feature.id], stages.find((s) => s.id === feature.currentStageId)?.gateType === "manual") : undefined}
    />
  );

  /* An empty lane and a lane with no matches say different things. */
  const nothingFound = <p className="lane-empty">No matches</p>;

  /* Behind the beta flag. */
  const mascots = showGroups && keepMascots && showBoardMascots({ cards: features.length, drawerOpen, narrowed: searching || activeFocus !== "all" });

  return (
    <>
    {showGroups && (
      <div className="board-controls">
        <div className="board-filters" role="group" aria-label="Filter cards">
          {([["all", "All cards"], ["needs-you", "Needs you"], ["running", "Running"]] as const).map(([value, label]) => (
            <button key={value} className="board-filter" aria-pressed={activeFocus === value} onClick={() => chooseFocus(value)}>
              {label}<span>{value === "all" ? matching.length : matching.filter((f) => workGroup(f, runStatusByFeature[f.id]) === value).length}</span>
            </button>
          ))}
        </div>
      </div>
    )}
    {showGroups && shown.length === 0 && (activeFocus !== "all" || searching) ? (
      <div className="board-caught-up" role="status" data-review-queue={focusedReview || undefined}>
        <span className="bento-moment" aria-hidden="true"><i /><i /><i /></span>
        <h2>{searching ? "No matching cards" : activeFocus === "needs-you" ? "All caught up" : "No agents running"}</h2>
        {searching && <p>Try another search or show all cards.</p>}
        {activeFocus !== "all" && <button className="btn" onClick={() => chooseFocus("all")}>Show all cards</button>}
      </div>
    ) : listView ? (
      <div className="board work-list" ref={boardRef} data-drawer-open={drawerOpen || undefined} data-review-queue={focusedReview || undefined}>
        {([["needs-you", "Needs you"], ["running", "Running"], ["ready", "Up next"], ["completed", "Completed"]] as [WorkGroup, string][]).map(([group, label]) => {
          const items = shown.filter((f) => workGroup(f, runStatusByFeature[f.id]) === group).sort((a, b) =>
            (sessionByFeature.get(b.id)?.latestRun.queuedAt ?? "").localeCompare(sessionByFeature.get(a.id)?.latestRun.queuedAt ?? ""));
          if (!items.length) return null;
          return <section className="work-group" key={group} aria-label={label}>
            <h2>{label}<span>{items.length}</span></h2>
            {items.map((feature) => <div className="work-row" key={feature.id}>
              {card(feature)}
              <span className="work-stage">{isFinished(feature) ? "Completed" : stages.find((s) => s.id === feature.currentStageId)?.name ?? "Backlog"}</span>
            </div>)}
          </section>;
        })}
        {features.length === 0 && <div className="board-caught-up"><h2>No cards yet</h2><p>Describe the work. Your agents can take it from there.</p><button className="btn btn-primary" onClick={onNewCard}>Add your first card</button></div>}
      </div>
    ) : (
    <>
    <div
      className="board"
      ref={boardRef}
      data-focused={activeFocus !== "all" || undefined}
      data-drawer-open={drawerOpen || undefined}
      data-grouped={relatedIds ? "" : undefined}
    >
      <Lane
        name="Backlog"
        ordinal="00"
        count={backlog.length}
        note="Ready to enter the pipeline"
        kind="backlog"
        empty={
          searching ? (
            nothingFound
          ) : (
            /* "Add your first card" only on a board with nothing in any lane. */
            <button className="lane-cta" onClick={onNewCard}>
              {features.length === 0 ? "Add your first card" : "Add a card"}
            </button>
          )
        }
        {...laneDropProps("backlog", (featureId) => onMove(featureId, null))}
      >
        {backlog.map(card)}
      </Lane>

      {stages.map((stage, i) => {
        const inStage = shown.filter((f) => inLane(f, stage.id));
        const agent = profiles.find((p) => p.id === stage.defaultAgentProfileId);
        return (
          <Lane
            key={stage.id}
            name={stage.name}
            ordinal={String(i + 1).padStart(2, "0")}
            count={inStage.length}
            agentMenu={
              <LaneAgentMenu
                stage={{ id: stage.id, name: stage.name }}
                agent={agent}
                profiles={profiles}
                onAssign={(profileId) => onAssignAgent(stage.id, profileId)}
                onEditAgent={onEditAgent}
                onNewAgent={onNewAgent}
              />
            }
            gateType={stage.gateType}
            kind="stage"
            expecting={expecting.has(stage.id)}
            {...(searching ? { empty: nothingFound } : {})}
            {...laneDropProps(stage.id, (featureId) => onMove(featureId, stage.id))}
          >
            {inStage.map(card)}
          </Lane>
        );
      })}

      {/* The Done lane takes drops from any lane, and the card keeps the stage
          it was dropped from. Cards are not draggable out: leaving is
          reopening, which discards the stage's verdicts. */}
      <Lane
        name="Completed"
        ordinal={String(stages.length + 1).padStart(2, "0")}
        count={finished.length}
        note="Finished work"
        kind="completed"
        expecting={expecting.has(DONE_LANE)}
        empty={searching ? nothingFound : <p className="lane-empty">Nothing finished yet</p>}
        {...laneDropProps(DONE_LANE, onFinish)}
      >
        {finished.map(card)}
      </Lane>
    </div>
    {mascots && <BoardMascots onNewCard={onNewCard} onDismiss={onDismissMascots} />}
    </>
    )}
    </>
  );
}

function Lane({
  name,
  ordinal,
  count,
  agentMenu,
  note,
  kind,
  gateType,
  empty,
  over,
  expecting,
  onDragOver,
  onDragLeave,
  onDrop,
  children,
}: {
  name: string;
  ordinal: string;
  count: number;
  agentMenu?: React.ReactNode;
  note?: string;
  kind?: "backlog" | "stage" | "completed";
  gateType?: string;
  empty?: React.ReactNode;
  over?: boolean;
  expecting?: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <section
      className="lane"
      data-kind={kind}
      data-occupied={count > 0 || undefined}
      data-drop={over || undefined}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="lane-head" data-expecting={expecting || undefined}>
        <div className="lane-title">
          <span className="lane-title-text" title={name}>
            <span className="lane-ord" aria-hidden="true">{ordinal}</span>
            <span className="lane-name">{name}</span>
          </span>
          <span className="lane-count">{count}</span>
        </div>
        {agentMenu ?? (
          // Backlog and Completed carry no agent. Stage lanes pass the menu.
          <span className="lane-agent lane-agent-empty">{note ?? "no agent assigned"}</span>
        )}
      </header>
      {kind === "stage" && <span className="lane-policy" title={gateType === "manual" ? "You review the work before it advances" : "Advances when its requirements pass"}>{gateType === "manual" ? "Review before advancing" : "Advances automatically"}</span>}
      <div className="lane-cards">
        {count === 0 && empty}
        {children}
      </div>
    </section>
  );
}

/** Memoized: a pulse tick on one card re-renders that card alone. */
const RUN_ACTIVE = new Set(["queued", "starting", "running"]);

const Card = memo(function Card({
  feature,
  state,
  runStatus,
  lastOutput,
  pulse,
  spend,
  selected,
  onSelect,
  childStats,
  inGroup,
  attentionLabel,
  session,
  agentName,
}: {
  feature: Feature;
  state: CardState;
  runStatus: string | undefined;
  lastOutput: string | undefined;
  pulse: CardPulse | undefined;
  spend: FeatureSpend | undefined;
  selected: boolean;
  onSelect: (id: string) => void;
  childStats: ChildStats | undefined;
  inGroup: boolean;
  attentionLabel?: string;
  session?: ProjectSession;
  agentName?: string;
}) {
  const finished = feature.status === "done" || feature.status === "cancelled";
  const spendLabel = finished && !session ? formatCardSpend(spend) : null;
  const runActive = RUN_ACTIVE.has(runStatus ?? "");
  // A session card waits in the backlog while its agent works, in no stage,
  // and says so.
  const stageless = !finished && isSessionCard(feature);
  const self = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected && self.current) revealCard(self.current);
  }, [selected]);

  /* The moment the agent stops: held while the closing sweep runs, then dropped. */
  const [finishing, setFinishing] = useState<"succeeded" | "failed" | null>(null);
  const wasActive = useRef(runActive);
  useEffect(() => {
    const stopped = wasActive.current && !runActive;
    wasActive.current = runActive;
    if (!stopped || REDUCED_MOTION) return;
    /*
     * The run's own outcome, not the card's state: a run can end on a card
     * its gate still holds.
     */
    if (runStatus !== "succeeded" && runStatus !== "failed") return;
    setFinishing(runStatus);
    const timer = setTimeout(() => setFinishing(null), 900);
    /*
     * Dropped here as well as on the timer: a run starting inside the 900ms
     * cancels the timer, and a card left wearing data-finish would hide the
     * next agent's glow.
     */
    return () => {
      clearTimeout(timer);
      setFinishing(null);
    };
  }, [runActive, runStatus]);

  return (
    <button
      ref={self}
      className="card"
      data-feature={feature.id}
      data-state={state}
      data-finish={finishing ?? undefined}
      data-related={inGroup ? "" : undefined}
      aria-pressed={selected}
      onClick={() => onSelect(feature.id)}
      /*
       * A finished card does not drag: the server refuses to move one until
       * it is reopened.
       */
      draggable={!finished}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-bento-feature", feature.id);
        e.dataTransfer.effectAllowed = "move";
      }}
    >
      <span className="card-title">{feature.title}</span>
      <span className="card-meta">
        <span className="status">
          <span className="dot" data-state={state} />
          {attentionLabel ?? stateLabel(state)}
        </span>
        {/* Only a finished card prints spend, and only when a CLI reported a figure. */}
        {(spendLabel || feature.prNumber || childStats || stageless) && (
          <span className="card-meta-end">
            {stageless && (
              <span className="chip chip-stageless" title="This agent works outside the pipeline. Start the pipeline to move the card into its first stage.">
                No stage
              </span>
            )}
            {/* A split card's badge. A chip and not a control: the card is
                itself a button, and a button inside it is invalid. */}
            {childStats && (
              <span
                className="chip chip-parts"
                data-tone={childTone(childStats)}
                title="This card was split. Open it to see the parts."
              >
                {childBadgeLabel(childStats)}
              </span>
            )}
            {spendLabel && (
              <span
                className="card-spend"
                title={
                  spend && spend.runsWithoutCost > 0
                    ? "Some runs reported no cost, so this is a floor."
                    : undefined
                }
              >
                {spendLabel}
              </span>
            )}
            {/* The pull request number links to it. */}
            {feature.prNumber &&
              (feature.prUrl ? (
                <a
                  className="chip chip-link"
                  href={feature.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                >
                  PR #{feature.prNumber}
                </a>
              ) : (
                <span className="chip">PR #{feature.prNumber}</span>
              ))}
          </span>
        )}
      </span>
      {session && <span className="card-session-meta">
        <span>{agentName ?? "Agent"} · {session.runCount} {session.runCount === 1 ? "run" : "runs"}</span>
        <span>
          <time dateTime={session.latestRun.queuedAt} title={new Date(session.latestRun.queuedAt).toLocaleString()}>{new Date(session.latestRun.queuedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time>
          {session.totalCostUsd !== null && <span title="Reported cost across agent runs. Some agents do not report cost, so this is a minimum."> · ${session.totalCostUsd.toFixed(2)}+</span>}
        </span>
      </span>}
      {/* The agent's words while it works, and its last words when it fails.
          Keyed on the run, not the card state, and hidden once everything
          settles. */}
      {lastOutput && (runActive || runStatus === "failed") && (
        <span className="card-line" title={lastOutput}>
          {lastOutput}
        </span>
      )}
      <Pulse pulse={pulse} />
    </button>
  );
});

/** One tick per recent agent event: a silent run looks different. */
function Pulse({ pulse }: { pulse: CardPulse | undefined }) {
  // Ticks accumulate only while this page is open, so none means "quiet now"
  // and nothing is drawn.
  if (!pulse || pulse.ticks.length === 0) return null;
  // Keys track each tick's position in the full history, so an arriving tick
  // mounts alone.
  const start = Math.max(0, pulse.ticks.length - 28);
  return (
    <span className="pulse" aria-hidden="true">
      {pulse.ticks.slice(-28).map((kind, i) => (
        <span key={start + i} className="pulse-tick" data-kind={kind} />
      ))}
    </span>
  );
}

export function cardState(feature: Feature, runStatus: string | undefined): CardState {
  // A card's own status outranks its last run.
  if (feature.status === "done") return "done";
  if (feature.status === "cancelled") return "cancelled";
  /*
   * An agent at work outranks the gate holding the card: a judge, a re-run or
   * a message starts an agent without clearing the gate. The gate shows again
   * when the run stops.
   */
  if (RUN_ACTIVE.has(runStatus ?? "")) return "running";
  if (feature.status === "gated") return "gated";
  if (runStatus === "succeeded") return "succeeded";
  if (runStatus === "failed") return "failed";
  return "idle";
}

function stateLabel(state: CardState): string {
  switch (state) {
    case "running":
      return "agent working";
    case "succeeded":
      return "agent finished";
    case "failed":
      return "agent failed";
    case "gated":
      return "pending approval";
    case "done":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "not started";
  }
}
