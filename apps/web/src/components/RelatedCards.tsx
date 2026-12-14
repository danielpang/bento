import { useEffect, useState } from "react";
import type { BentoClient, RelatedCard, RelatedGroup } from "@bento/api-client";
import { Modal } from "./Modal.js";

/**
 * A split card with an arrow to each of its parts, one level deep. Rows come
 * from the server, not the open board, so a finished or moved part is still
 * shown.
 */

const PARENT_W = 232;
const CHILD_W = 300;
const CARD_H = 74;
const ROW_GAP = 16;
/** The gutter the trunk runs down, between the two columns. */
const TRUNK_GAP = 88;
/** How far short of a card the line stops, leaving room for the head. */
const ARROW_LEN = 9;

export interface GroupBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GroupLink {
  /** Path data. Only M, H and V: a diagonal cannot be expressed here. */
  d: string;
  tip: { x: number; y: number };
}

export interface GroupLayout {
  width: number;
  height: number;
  parent: GroupBox;
  children: GroupBox[];
  links: GroupLink[];
}

/**
 * Where everything sits, computed from the number of parts, so the arrows and
 * the cards read the same numbers. Every segment is an H or a V, so no
 * diagonal can be drawn.
 */
export function layoutGroup(count: number): GroupLayout {
  const stack = count > 0 ? count * CARD_H + (count - 1) * ROW_GAP : 0;
  const height = Math.max(stack, CARD_H);
  const width = PARENT_W + TRUNK_GAP + CHILD_W;
  const childX = PARENT_W + TRUNK_GAP;
  const trunkX = PARENT_W + Math.round(TRUNK_GAP / 2);
  const parent: GroupBox = { x: 0, y: Math.round((height - CARD_H) / 2), w: PARENT_W, h: CARD_H };
  const top = Math.round((height - stack) / 2);
  const children: GroupBox[] = [];
  const links: GroupLink[] = [];
  const fromY = parent.y + Math.round(CARD_H / 2);
  for (let i = 0; i < count; i += 1) {
    const box: GroupBox = { x: childX, y: top + i * (CARD_H + ROW_GAP), w: CHILD_W, h: CARD_H };
    children.push(box);
    const toY = box.y + Math.round(CARD_H / 2);
    // Out of the parent's right edge, along the shared trunk, then in to the
    // child's left edge. A part level with the parent gets a zero length V.
    links.push({
      d: `M ${PARENT_W} ${fromY} H ${trunkX} V ${toY} H ${childX - ARROW_LEN}`,
      tip: { x: childX, y: toY },
    });
  }
  return { width, height, parent, children, links };
}

function cardTone(card: RelatedCard): string {
  if (card.status === "done") return "done";
  if (card.status === "cancelled") return "cancelled";
  if (card.runStatus && ["queued", "starting", "running"].includes(card.runStatus)) return "running";
  if (card.status === "gated") return "gated";
  if (card.runStatus === "succeeded") return "succeeded";
  if (card.runStatus === "failed") return "failed";
  return "idle";
}

function toneWords(tone: string): string {
  switch (tone) {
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

function MiniCard({
  card,
  box,
  role,
  current,
  onSelect,
}: {
  card: RelatedCard;
  box: GroupBox;
  role: "parent" | "child";
  current: boolean;
  onSelect: (featureId: string) => void;
}) {
  const tone = cardTone(card);
  return (
    <button
      type="button"
      className="related-card"
      data-role={role}
      data-current={current ? "" : undefined}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      onClick={() => onSelect(card.id)}
    >
      <span className="related-card-title" title={card.title}>
        {card.title}
      </span>
      <span className="related-card-meta">
        <span className="status">
          <span className="dot" data-state={tone} />
          {toneWords(tone)}
        </span>
        <span className="related-card-stage">{card.stageName ?? "Backlog"}</span>
        {card.costUsd !== null && <span className="related-card-spend">${card.costUsd.toFixed(2)}</span>}
        {card.prNumber !== null && <span className="chip">PR #{card.prNumber}</span>}
      </span>
    </button>
  );
}

/** Split from the fetching so a test can render a known group. */
export function RelatedGraph({
  group,
  currentId,
  onSelect,
}: {
  group: RelatedGroup;
  currentId: string;
  onSelect: (featureId: string) => void;
}) {
  const layout = layoutGroup(group.children.length);
  return (
    <div className="related-graph" style={{ width: layout.width, height: layout.height }}>
      {/* Under the cards, and inert: everything clickable here is a card. */}
      <svg
        className="related-links"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        aria-hidden="true"
        focusable="false"
      >
        {layout.links.map((link, i) => (
          <g key={group.children[i]?.id ?? i}>
            <path className="related-link" d={link.d} />
            {/* A polygon, so the path data stays M, H and V only. */}
            <polygon
              className="related-arrowhead"
              points={`${link.tip.x - ARROW_LEN},${link.tip.y - 5} ${link.tip.x},${link.tip.y} ${link.tip.x - ARROW_LEN},${link.tip.y + 5}`}
            />
          </g>
        ))}
      </svg>
      <MiniCard
        card={group.parent}
        box={layout.parent}
        role="parent"
        current={group.parent.id === currentId}
        onSelect={onSelect}
      />
      {group.children.map((child, i) => (
        <MiniCard
          key={child.id}
          card={child}
          box={layout.children[i]!}
          role="child"
          current={child.id === currentId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

export function RelatedCardsDialog({
  client,
  featureId,
  onClose,
  onSelect,
}: {
  client: BentoClient;
  featureId: string;
  onClose: () => void;
  onSelect: (featureId: string) => void;
}) {
  const [group, setGroup] = useState<RelatedGroup | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    void client
      .relatedFeatures(featureId)
      .then((result) => {
        if (cancelled) return;
        setGroup(result);
        setState("ready");
      })
      .catch(() => {
        if (cancelled) return;
        setState("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [client, featureId]);

  const total = group?.children.length ?? 0;
  return (
    <Modal
      title="Related cards"
      description={
        state === "ready" && group
          ? `“${group.parent.title}” was split into ${total === 1 ? "1 part" : `${total} parts`}. Each part is an ordinary card with its own branch.`
          : undefined
      }
      wide
      onClose={onClose}
      actions={
        <button className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
      }
    >
      {state === "loading" && <p className="muted">Loading…</p>}
      {state === "failed" && (
        <p className="error" role="alert">
          Could not load the related cards. Close this and try again.
        </p>
      )}
      {state === "ready" && !group && <p className="muted">This card is not part of a split.</p>}
      {state === "ready" && group && (
        <div className="related-scroll">
          <RelatedGraph
            group={group}
            currentId={featureId}
            onSelect={(id) => {
              onSelect(id);
              onClose();
            }}
          />
        </div>
      )}
    </Modal>
  );
}
