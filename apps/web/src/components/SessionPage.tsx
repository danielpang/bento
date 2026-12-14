import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@bento/api-client";
import type { AgentProfile, AgentRun, BentoClient, Feature, FeatureChanges, FeatureEvent, Stage } from "@bento/api-client";
import { AgentMark, harnessName } from "./AgentMark.js";
import { AgentSession } from "./AgentSession.js";
import { ChatSkeleton } from "./Skeleton.js";
import { DiffReview, type LineQuote } from "./DiffReview.js";
import { useToast } from "./Toasts.js";
import { isSessionCard } from "./ui.js";
import { needsSendBackPrompt, SEND_BACK_NOTICE } from "@bento/core";

/**
 * A card's agent conversation in its own tab, the same component as the
 * drawer's session. The sessions tab's split view seats this page in its
 * right pane.
 */
export function SessionPage({
  client,
  featureId,
  onClose,
  refreshSignal,
}: {
  client: BentoClient;
  featureId: string;
  /** Set when this is a pane in the sessions split, not its own tab. */
  onClose?: () => void;
  /** Set by a parent holding the board stream: do not open a second one. */
  refreshSignal?: number;
}) {
  const toast = useToast();
  const [feature, setFeature] = useState<(Feature & { runs: AgentRun[] }) | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  /** The card is gone rather than unreachable, which gets its own message. */
  const [deleted, setDeleted] = useState(false);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [changes, setChanges] = useState<FeatureChanges | null>(null);
  const [quote, setQuote] = useState<LineQuote | null>(null);
  const [pane, setPane] = useState<"chat" | "changes">("chat");
  const [history, setHistory] = useState<FeatureEvent[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [detail, profileRows, committed, events] = await Promise.all([
        client.getFeature(featureId),
        client.listProfiles(),
        client.getChanges(featureId).catch(() => null),
        client.getHistory(featureId).catch(() => [] as FeatureEvent[]),
      ]);
      // After the feature, because the pipeline is keyed by project. Absent
      // stages only degrade the run picker's labels.
      const pipeline = await client.getPipeline(detail.projectId).catch(() => null);
      setFeature(detail);
      setProfiles(profileRows);
      setChanges(committed);
      setStages(pipeline?.stages ?? []);
      setHistory(events);
      setLoadFailed(false);
    } catch (err) {
      // A 404 is the card being gone, or never this tenant's; the server
      // answers both the same way on purpose.
      if (err instanceof ApiError && err.status === 404) {
        setDeleted(true);
        return;
      }
      // The toast says what went wrong, and the flag keeps the page from
      // rendering blank.
      toast.fail(err);
      setLoadFailed(true);
    }
  }, [client, featureId, toast]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Run state changes arrive on the project's board stream. Events during a
  // reconnect are not persisted, so resync. Only when no parent is already
  // listening.
  useEffect(() => {
    if (refreshSignal !== undefined) return;
    if (!feature?.projectId) return;
    let timer: number | null = null;
    const schedule = () => {
      timer ??= window.setTimeout(() => {
        timer = null;
        void refresh();
      }, 250);
    };
    const stop = client.streamBoard(feature.projectId, schedule, schedule);
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [client, feature?.projectId, refresh, refreshSignal]);

  // The parent's stream, relayed. Only changes from its starting value
  // refetch.
  const seenSignal = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal === undefined) return;
    if (seenSignal.current === refreshSignal) return;
    seenSignal.current = refreshSignal;
    void refresh();
  }, [refreshSignal, refresh]);

  /** The way out, rendered in every state, even a failed load. */
  const exit = onClose ? (
    <button type="button" className="btn btn-ghost" onClick={onClose}>
      Close
    </button>
  ) : (
    <a className="btn btn-ghost" href="/sessions">
      Back
    </a>
  );

  if (deleted) {
    return (
      <div className="session-page">
        <header className="session-head">
          <h1>Conversation</h1>
          {exit}
        </header>
        <p className="error">This card was deleted.</p>
        <p className="muted">It is no longer on the board, and its transcript went with it.</p>
      </div>
    );
  }
  if (loadFailed) {
    return (
      <div className="session-page">
        <header className="session-head">
          <h1>Conversation</h1>
          {exit}
        </header>
        <p className="error">Could not load this card.</p>
        <p className="muted">Check that the server is reachable and that you are signed in.</p>
        <div className="actions">
          <button
            className="btn btn-primary"
            onClick={() => {
              setLoadFailed(false);
              void refresh();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (!feature) {
    return (
      <div className="session-page" aria-busy="true">
        <header className="session-head">
          <h1>Conversation</h1>
          {exit}
        </header>
        <ChatSkeleton tall />
      </div>
    );
  }

  const finished = feature.status === "done" || feature.status === "cancelled";
  const hasDiff = !!changes && changes.repositories.some((r) => r.diff.trim().length > 0);
  const showSendBackNotice = needsSendBackPrompt({
    status: feature.status,
    currentStageId: feature.currentStageId,
    history,
    runs: feature.runs,
  });

  const latestRun = feature.runs[0];
  const latestProfile = latestRun ? profiles.find((p) => p.id === latestRun.agentProfileId) : undefined;

  return (
    <div className={hasDiff ? "session-page session-page-review" : "session-page"}>
      <header className="session-head">
        <h1 title={feature.title}>{feature.title}</h1>
        {latestProfile && (
          <span className="chip agent-chip" title={`${harnessName(latestProfile.cli)} on ${latestProfile.model}`}>
            <AgentMark cli={latestProfile.cli} decorative />
            {harnessName(latestProfile.cli)} · {latestProfile.model}
          </span>
        )}
        <span className="chip" data-status={feature.status}>
          {feature.status === "done" ? "completed" : feature.status === "gated" ? "pending approval" : feature.status}
        </span>
        {exit}
      </header>
      {showSendBackNotice && (
        <p className="card-notice" role="status">
          {SEND_BACK_NOTICE}
        </p>
      )}
      {hasDiff && (
        <div className="pane-toggle" role="group" aria-label="Pane">
          <button type="button" aria-pressed={pane === "chat"} onClick={() => setPane("chat")}>
            Conversation
          </button>
          <button type="button" aria-pressed={pane === "changes"} onClick={() => setPane("changes")}>
            Changes
          </button>
        </div>
      )}
      {/* With committed changes: the diff on the left, the agent on the right,
          and any line can be quoted into the conversation. On one column the
          toggle picks one. */}
      <div className={hasDiff ? "session-body review-grid" : "session-body"} data-pane={hasDiff ? pane : undefined}>
        {hasDiff && changes && (
          <div className="review-diff">
            <span className="label">Changes</span>
            <DiffReview
              changes={changes}
              // On one column a quote must also bring the conversation pane
              // back.
              onQuote={(q) => {
                setQuote(q);
                setPane("chat");
              }}
            />
          </div>
        )}
        <AgentSession
          client={client}
          featureId={feature.id}
          runs={feature.runs}
          profiles={profiles}
          // A session's runs name the first stage only as bookkeeping, so its
          // picker names the agent instead.
          {...(isSessionCard(feature) ? {} : { stages })}
          finished={finished}
          onChanged={() => void refresh()}
          quote={quote}
          onQuoteClear={() => setQuote(null)}
        />
      </div>
    </div>
  );
}
