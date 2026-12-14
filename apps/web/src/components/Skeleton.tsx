import { rememberedStageCount, skeletonStageCount, type StorageWindow } from "../board-shape.js";
import { COLUMN_PITCH, NODE_HEIGHT, NODE_WIDTH, ROW_PITCH, edgePath } from "../swarm/layout.js";
import { BrandLockup } from "./BrandLockup.js";
import { TabScroll } from "./TabScroll.js";

/** Placeholder shapes that hold layout while a fetch is in flight. */

export function Skeleton({
  className,
  width,
  height,
  radius,
}: {
  className?: string;
  width?: string | number;
  height?: string | number;
  radius?: string | number;
}) {
  return (
    <span
      className={className ? `skeleton ${className}` : "skeleton"}
      aria-hidden="true"
      style={{
        width: width ?? undefined,
        height: height ?? undefined,
        borderRadius: radius ?? undefined,
      }}
    />
  );
}

function LoadingStatus({ label }: { label: string }) {
  return (
    <span className="visually-hidden" role="status">
      {label}
    </span>
  );
}

function SkeletonCard({ title = "72%" }: { title?: string }) {
  return (
    <div className="skeleton-card">
      <Skeleton height={13} width={title} />
      <Skeleton height={10} width="42%" />
    </div>
  );
}

/**
 * The board's columns, unnamed, because stage names are data. Draws as many
 * stage columns as the project's board last loaded with (board-shape.ts), at
 * most five, else the seeded pipeline's length. Backlog and done are always
 * here. The project prop is required; pass null where there is none.
 */
const BACKLOG_LANE = { title: "4.6rem", cards: ["78%", "54%"] };
const DONE_LANE = { title: "3.2rem", cards: [] as string[] };
const STAGE_LANES = [
  { title: "7.2rem", cards: ["66%"] },
  { title: "5.4rem", cards: ["71%", "48%"] },
  { title: "6.8rem", cards: ["63%"] },
  { title: "8.1rem", cards: ["62%"] },
  { title: "6.0rem", cards: ["74%", "58%"] },
];

export function skeletonLanes(stages: number) {
  const count = skeletonStageCount(stages);
  return [
    BACKLOG_LANE,
    ...Array.from({ length: count }, (_, i) => STAGE_LANES[i % STAGE_LANES.length]!),
    DONE_LANE,
  ];
}

export function BoardSkeleton({
  projectId,
  browser,
}: {
  projectId: string | null;
  /** Tests only: the storage to read instead of the window's. */
  browser?: StorageWindow | null;
}) {
  const stages = browser === undefined ? rememberedStageCount(projectId) : rememberedStageCount(projectId, browser);
  return (
    <div className="board" aria-busy="true" aria-label="Loading board">
      <LoadingStatus label="Loading board" />
      {skeletonLanes(stages).map((lane, i) => (
        <section key={i} className="lane" data-kind="stage">
          <header className="lane-head">
            <div className="lane-title">
              <span className="lane-title-text">
                <Skeleton className="lane-ord" height={28} width={28} />
                <Skeleton height={12} width={lane.title} />
              </span>
              <Skeleton height={11} width="1.1rem" />
            </div>
            <Skeleton height={10} width="5.2rem" />
          </header>
          <div className="lane-policy"><Skeleton height={10} width="6rem" /></div>
          <div className="lane-cards">
            {lane.cards.length === 0 ? (
              <div className="lane-empty skeleton-slot" />
            ) : (
              lane.cards.map((title, j) => <SkeletonCard key={j} title={title} />)
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

/** A small tree in the swarm diagram's own units, not the swarm's real plan. */
const SWARM_SKELETON_NODES = [
  { col: 1, row: 0, title: "68%" },
  { col: 0, row: 1, title: "74%" },
  { col: 1, row: 1, title: "58%" },
  { col: 2, row: 1, title: "66%" },
];
const SWARM_SKELETON_WIDTH = 2 * COLUMN_PITCH + NODE_WIDTH;
const SWARM_SKELETON_HEIGHT = ROW_PITCH + NODE_HEIGHT;

export function SwarmPageSkeleton() {
  return (
    <div className="swarm-page swarm-page-skeleton" aria-busy="true" aria-label="Loading swarm">
      <LoadingStatus label="Loading swarm" />
      <div className="swarm-top" aria-hidden="true">
        <header className="swarm-title-row">
          <div className="swarm-title-copy">
            <Skeleton height={26} width="13rem" radius={6} />
            <div className="swarm-title-meta">
              <Skeleton height={12} width="7.4rem" />
              <Skeleton height={12} width="9rem" />
            </div>
          </div>
          <div className="swarm-title-actions">
            <Skeleton className="skeleton-btn" width="4.8rem" />
            <Skeleton className="skeleton-btn" width="5.2rem" />
            <Skeleton className="skeleton-btn" width="6.4rem" />
          </div>
        </header>

        <div className="swarm-stats">
          {[0, 1, 2, 3, 4, 5].map((cell) => (
            <div key={cell} className="swarm-stat">
              <Skeleton height={11} width="3.6rem" />
              <Skeleton height={18} width="5rem" />
            </div>
          ))}
        </div>

      </div>

      <div className="swarm-body" aria-hidden="true">
        <div className="swarm-main">
      <div className="swarm-viewbar" aria-hidden="true">
        <Skeleton height={13} width="4.4rem" />
        <Skeleton height={28} width="8.6rem" radius={6} />
      </div>

      <div className="swarm-stage swarm-stage-skeleton" aria-hidden="true">
        <div
          className="swarm-skeleton-tree"
          style={{ aspectRatio: `${SWARM_SKELETON_WIDTH} / ${SWARM_SKELETON_HEIGHT}` }}
        >
          <svg
            className="swarm-edges"
            viewBox={`0 0 ${SWARM_SKELETON_WIDTH} ${SWARM_SKELETON_HEIGHT}`}
            preserveAspectRatio="none"
          >
            {SWARM_SKELETON_NODES.filter((n) => n.row === 1).map((n) => (
              <path
                key={n.col}
                className="swarm-edge swarm-skeleton-edge"
                d={edgePath({ x: COLUMN_PITCH, y: 0 }, { x: n.col * COLUMN_PITCH, y: ROW_PITCH })}
                fill="none"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {SWARM_SKELETON_NODES.map((n, i) => (
            <div
              key={i}
              className="swarm-skeleton-node"
              style={{
                left: `${((n.col * COLUMN_PITCH) / SWARM_SKELETON_WIDTH) * 100}%`,
                top: `${((n.row * ROW_PITCH) / SWARM_SKELETON_HEIGHT) * 100}%`,
                width: `${(NODE_WIDTH / SWARM_SKELETON_WIDTH) * 100}%`,
                height: `${(NODE_HEIGHT / SWARM_SKELETON_HEIGHT) * 100}%`,
              }}
            >
              <span className="swarm-node-head">
                <Skeleton width={18} height={18} radius="50%" />
                <span className="skeleton-lines">
                  <Skeleton height={12} width={n.title} />
                  <Skeleton height={12} width="44%" />
                </span>
              </span>
              <span className="swarm-node-foot">
                <Skeleton height={10} width="46%" />
                <Skeleton height={10} width="22%" />
              </span>
            </div>
          ))}
        </div>
      </div>
        </div>
        <aside className="swarm-rail" aria-hidden="true">
          <div className="swarm-rail-head">
            <Skeleton height={11} width="2.8rem" />
          </div>
          <section className="swarm-card">
            <div className="swarm-card-head">
              <Skeleton height={11} width="2.4rem" />
            </div>
            <div className="swarm-goal-text">
              <Skeleton className="swarm-skeleton-excerpt" height={12} width="86%" />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

export function SessionsListSkeleton({
  rows = 6,
  framed = false,
}: {
  rows?: number;
  framed?: boolean;
}) {
  const list = (
    <div className="sessions-list" aria-busy="true">
      <LoadingStatus label="Loading sessions" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="session-card" aria-hidden="true">
          <Skeleton className="skeleton-avatar" radius="7px" width={28} height={28} />
          <span className="session-card-main">
            <span className="session-card-top">
              <Skeleton height={13} width={`${58 + ((i * 13) % 22)}%`} />
              <Skeleton height={11} width="2.4rem" />
            </span>
            <Skeleton height={11} width={`${40 + ((i * 9) % 18)}%`} />
          </span>
        </div>
      ))}
    </div>
  );
  if (!framed) return list;
  return <div className="sessions-screen"><div className="surface-heading" aria-hidden="true"><div className="skeleton-lines"><Skeleton height={24} width="7rem" /><Skeleton height={13} width="14rem" /></div></div>{list}</div>;
}

/** `framed` adds the intro and window picker as bones for the route fallback. */
export function AnalyticsPageSkeleton({
  rows = 6,
  framed = true,
}: {
  rows?: number;
  framed?: boolean;
}) {
  const body = (
    <>
      <LoadingStatus label="Loading analytics" />
      <div className="analytics-body" aria-hidden="true">
        <div className="analytics-tiles">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="analytics-tile">
              <Skeleton height={11} width="5.5rem" />
              <Skeleton height={33} width="3rem" />
              <Skeleton height={12} width="7rem" />
            </div>
          ))}
        </div>
        <div className="analytics-section">
          <Skeleton height={16} width="6rem" />
          <div className="analytics-chart">
            <Skeleton className="analytics-chart-plot" />
          </div>
        </div>
        <div className="analytics-section">
          <div className="analytics-table-scroll">
            <table className="spend-table">
              <thead>
                <tr>
                  <th scope="col">Card</th>
                  <th scope="col" className="spend-col">
                    Spend
                  </th>
                  <th scope="col" className="spend-col">
                    Runs
                  </th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: rows }, (_, i) => (
                  <tr key={i}>
                    <td>
                      <Skeleton height={14} width={`${52 + ((i * 11) % 28)}%`} />
                    </td>
                    <td className="spend-col">
                      <Skeleton height={14} width="3.2rem" />
                    </td>
                    <td className="spend-col">
                      <Skeleton height={14} width="1.4rem" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
  if (!framed) return body;
  return (
    <div className="analytics-screen" aria-busy="true">
      <header className="analytics-intro" aria-hidden="true">
        <Skeleton height={13} width="7rem" />
        <Skeleton className="analytics-title" height={24} width="6rem" />
      </header>
      <div className="analytics-filters" aria-hidden="true">
        <Skeleton height={28} width="14rem" radius={7} />
      </div>
      {body}
    </div>
  );
}

export function ArtifactsGridSkeleton({
  tiles = 8,
  framed = true,
}: {
  tiles?: number;
  framed?: boolean;
}) {
  const grid = (
    <div className="artifacts-grid" aria-busy="true">
      <LoadingStatus label="Loading artifacts" />
      {Array.from({ length: tiles }, (_, i) => (
        <div key={i} className="artifacts-tile" aria-hidden="true">
          <Skeleton className="artifacts-tile-preview" radius={8} />
          <Skeleton height={14} width={`${50 + ((i * 11) % 30)}%`} />
          <Skeleton height={11} width="60%" />
        </div>
      ))}
    </div>
  );
  if (!framed) return grid;
  return (
    <div className="artifacts-screen" aria-busy="true">
      <div className="surface-heading" aria-hidden="true">
        <Skeleton height={24} width="7rem" />
        <Skeleton height={13} width="18rem" />
      </div>
      {grid}
    </div>
  );
}

export function ArtifactsDetailSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="artifacts-split" aria-busy="true">
      <LoadingStatus label="Loading artifacts" />
      <div className="artifacts-files" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <Skeleton key={i} height={44} width="100%" radius={8} />
        ))}
      </div>
      <div className="artifacts-divider" aria-hidden="true" />
      <div className="artifacts-reader" aria-hidden="true">
        <div className="artifacts-reader-body skeleton-stack">
          <Skeleton height={18} width="40%" />
          <Skeleton height={12} width="88%" />
          <Skeleton height={12} width="74%" />
          <Skeleton height={12} width="81%" />
        </div>
      </div>
    </div>
  );
}

export function SessionPageSkeleton() {
  return (
    <div className="session-page" aria-busy="true">
      <LoadingStatus label="Loading conversation" />
      <header className="session-head">
        <Skeleton height={17} width="42%" />
        <Skeleton height={20} width="4.5rem" radius={3} />
      </header>
      <ChatSkeleton tall />
    </div>
  );
}

export function ChatSkeleton({ tall = false }: { tall?: boolean }) {
  return (
    <div className={`chat${tall ? " chat-skeleton-tall" : ""}`} aria-hidden="true">
      <div className="chat-row chat-row-assistant">
        <div className="chat-bubble chat-bubble-assistant skeleton-bubble">
          <Skeleton height={12} width="88%" />
          <Skeleton height={12} width="64%" />
          <Skeleton height={12} width="72%" />
        </div>
      </div>
      <div className="chat-row chat-row-user">
        <div className="chat-bubble chat-bubble-user skeleton-bubble">
          <Skeleton height={12} width="70%" />
        </div>
      </div>
      <div className="chat-row chat-row-assistant">
        <div className="chat-bubble chat-bubble-assistant skeleton-bubble">
          <Skeleton height={12} width="80%" />
          <Skeleton height={12} width="52%" />
        </div>
      </div>
    </div>
  );
}

export function SettingsBodySkeleton({ cards = 2 }: { cards?: number }) {
  return (
    <div aria-busy="true">
      <LoadingStatus label="Loading settings" />
      {Array.from({ length: cards }, (_, i) => (
        <section key={i} className="section settings-card" aria-hidden="true">
          <Skeleton height={14} width="8rem" />
          <div className="skeleton-stack">
            <Skeleton height={12} width="92%" />
            <Skeleton height={12} width="74%" />
            <Skeleton height={12} width="83%" />
          </div>
        </section>
      ))}
    </div>
  );
}

export function SettingsPageSkeleton() {
  return (
    <div className="app" aria-busy="true">
      <LoadingStatus label="Loading settings" />
      <header className="topbar">
        <BrandLockup />
        <span className="topbar-spacer" />
        <Skeleton className="skeleton-btn" />
      </header>
      <div className="settings-page">
        <Skeleton height={22} width="7rem" />
        <div className="settings-layout">
        <div className="settings-navigation">
        <TabScroll>
          <div className="tab-row" aria-hidden="true">
            {["5.2rem", "4.4rem", "3.6rem", "3.8rem", "3.6rem", "3.2rem"].map((w) => (
              <Skeleton key={w} height={11} width={w} />
            ))}
          </div>
        </TabScroll>
        </div>
        <div className="settings-content">
          <div className="settings-section-heading skeleton-lines"><Skeleton height={22} width="8rem" /></div>
          <SettingsBodySkeleton />
        </div>
        </div>
      </div>
    </div>
  );
}

export function SettingsCardSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <section className="section settings-card" aria-busy="true">
      <LoadingStatus label="Loading" />
      <Skeleton height={14} width="7rem" />
      <div className="skeleton-stack">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="gate-check" aria-hidden="true">
            <span className="gate-check-text skeleton-lines">
              <Skeleton height={13} width={`${56 + i * 8}%`} />
              <Skeleton height={11} width={`${34 + i * 6}%`} />
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function ListRowsSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skeleton-stack" aria-busy="true">
      <LoadingStatus label="Loading" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="gate-check" aria-hidden="true">
          <span className="gate-check-text skeleton-lines">
            <Skeleton height={13} width={`${60 - i * 7}%`} />
            <Skeleton height={11} width={`${40 + i * 5}%`} />
          </span>
        </div>
      ))}
    </div>
  );
}

export function RepoCardSkeleton() {
  return (
    <div className="repo-card" aria-hidden="true">
      <div className="repo-card-head">
        <Skeleton height={10} width="1.4rem" />
        <Skeleton height={14} width="6rem" />
      </div>
      <Skeleton height={11} width="70%" />
      <div className="repo-commands">
        <Skeleton height={36} width="100%" />
        <Skeleton height={36} width="100%" />
      </div>
    </div>
  );
}

export function PageSkeleton() {
  return (
    <div className="app" aria-busy="true">
      <LoadingStatus label="Loading" />
      <header className="topbar">
        <BrandLockup />
        <span className="topbar-spacer" />
      </header>
      <div className="page-skeleton">
        <Skeleton className="page-skeleton-block" />
      </div>
    </div>
  );
}

export function CenteredPanelSkeleton() {
  return (
    <div className="center" aria-busy="true">
      <LoadingStatus label="Loading" />
      <div className="card-panel card-panel-centered" aria-hidden="true">
        <Skeleton height={20} width="9rem" />
        <div className="skeleton-stack">
          <Skeleton height={12} width="100%" />
          <Skeleton height={12} width="82%" />
          <Skeleton height={36} width="100%" />
        </div>
      </div>
    </div>
  );
}
