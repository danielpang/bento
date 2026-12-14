import { useEffect, useRef, type RefObject } from "react";
import { forgetsBetweenRuns, hasNoLiveTranscript, reportsCost } from "@bento/core";
import { useSheetLayer } from "../sheet-layer.js";

/** Escape closes the drawer, matching the Modal. */
export function useEscapeToClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

/**
 * Closes a panel on Escape or an outside mousedown (not click, so the press
 * does not land behind it); returns the panel ref. Portalled dialogs mark
 * themselves `data-portal-layer`, since containment cannot see them. The
 * handler is read through a ref so listeners bind once.
 */
/** True for anything inside a dialog or menu rendered in a portal. */
function inPortalLayer(node: EventTarget | null): boolean {
  return node instanceof Element && node.closest("[data-portal-layer]") !== null;
}

export function useDismissable<T extends HTMLElement>(onClose: () => void, keepOpenOn?: string): RefObject<T | null> {
  const panel = useRef<T | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useSheetLayer(panel);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Capture phase only: React flushes a discrete event synchronously, so
      // a later listener would find the dialog unmounted and close the panel
      // too.
      if (document.querySelector("[data-portal-layer]")) return;
      closeRef.current();
    };
    const onDown = (e: MouseEvent) => {
      const el = panel.current;
      if (!el || el.contains(e.target as Node) || inPortalLayer(e.target)) return;
      // Switching cards in a review queue replaces the detail in place.
      // Closing on mousedown would remove the card before its click.
      if (keepOpenOn && e.target instanceof Element && e.target.closest(keepOpenOn)) return;
      closeRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [keepOpenOn]);

  return panel;
}

/** One name per requirement, where it is chosen and where its verdict is read. */
export const CRITERION_NAMES: Record<string, string> = {
  manual: "A person approves",
  run_succeeded: "The agent finished",
  agent_judge: "An agent verifies the work is complete",
  command: "A command succeeds",
  checks_pass: "GitHub checks pass",
  pr_comments_resolved: "No unresolved review comments",
};

/** Names a requirement, including types a newer server sends. */
export function criterionName(type: string): string {
  return CRITERION_NAMES[type] ?? "A requirement this version does not recognize";
}

/**
 * Live tools: pi and Codex steer mid-task; Claude Code and opencode queue.
 * Others take messages between runs.
 */
export const LIVE_TOOLS: Record<string, "steer" | "queue" | undefined> = {
  pi: "steer",
  "claude-code": "queue",
  codex: "steer",
  opencode: "queue",
};

/** Tools whose live mode came with the liveSession record; without it, one-shot. */
const LIVE_SINCE_RECORD: ReadonlySet<string> = new Set(["codex", "opencode"]);

/** Tools whose live session can stop a turn and keep the run open. */
export const INTERRUPTIBLE_TOOLS: ReadonlySet<string> = new Set(["claude-code", "codex", "opencode", "pi"]);

/** The run's liveSession record decides; before it exists, the tool does. */
export function runLiveKind(cli: string, liveSession: boolean | null | undefined): "steer" | "queue" | undefined {
  if (liveSession === false) return undefined;
  if (liveSession === true) return LIVE_TOOLS[cli];
  return LIVE_SINCE_RECORD.has(cli) ? undefined : LIVE_TOOLS[cli];
}

/** Tools whose upstream interface is explicitly unstable. */
export const PREVIEW_TOOLS: Record<string, true | undefined> = { dsh: true };

/** Mid-run messaging and cost reporting, as chip data. `detail` is the sentence. */
export interface ToolCapability {
  icon: "steer" | "queue" | "between-runs" | "cost" | "no-cost";
  label: string;
  detail: string;
}

export function toolCapabilities(cli: string, model?: string): ToolCapability[] {
  const live = LIVE_TOOLS[cli];
  const messaging: ToolCapability =
    live === "steer"
      ? { icon: "steer", label: "Steer mid-run", detail: "Messages steer it while it works." }
      : live === "queue"
        ? {
            icon: "queue",
            label: "Queues mid-run",
            detail: "Messages queue behind the current step, in the same conversation.",
          }
        : {
            icon: "between-runs",
            label: "Between runs",
            detail: forgetsBetweenRuns(cli)
              ? "Messages are delivered when the run ends, as a new run."
              : "Messages are delivered when the run ends, resuming the same session.",
          };

  // A tool that reports cost but not on this model is Claude Code on
  // Ollama: its figure would be priced as a Claude model, so it is skipped.
  const cost: ToolCapability = reportsCost(cli, model)
    ? { icon: "cost", label: "Reports cost", detail: "Reports what a run cost." }
    : reportsCost(cli)
      ? {
          icon: "no-cost",
          label: "No cost on Ollama",
          detail: "Cost is not reported on Ollama models. Claude Code would price them as Claude models, so the figure would be wrong.",
        }
      : { icon: "no-cost", label: "No cost", detail: "Cost is not reported." };

  return [messaging, cost];
}

/** The same two facts as one sentence, for where a chip does not fit. */
export function toolCapability(cli: string, model?: string): string {
  const quiet = hasNoLiveTranscript(cli) ? "Prints nothing until the run ends. " : "";
  return quiet + toolCapabilities(cli, model).map((c) => c.detail).join(" ");
}

/** A Sessions tab card with no stage yet; its runs name the first stage pro forma. */
export function isSessionCard(feature: { standalone?: boolean; currentStageId: string | null }): boolean {
  return Boolean(feature.standalone) && feature.currentStageId === null;
}
