import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { BentoClient } from "@bento/api-client";
import { ONBOARDING_REENABLE_NOTE, onboardingMissing, onboardingWarning } from "../onboarding.js";
import {
  captureOnboardingFinishClicked,
  captureOnboardingSkipClicked,
  captureOnboardingStepOpened,
  captureOnboardingStepViewed,
  captureOnboardingWalkthroughShown,
} from "../posthog.js";
import { hasProviderKey } from "../provider-tabs.js";
import { ProviderKeysCard } from "./Credentials.js";
import { PersonalAgentAccounts } from "./PersonalAgentAccounts.js";
import { Modal } from "./Modal.js";
import { OnboardingSkipWarning } from "./OnboardingSkipWarning.js";
import { useToast } from "./Toasts.js";


export type OnboardingStep = "repository" | "github" | "providers" | "agents" | "pipeline";

export const ONBOARDING_STEPS: readonly OnboardingStep[] = ["repository", "github", "providers", "agents", "pipeline"];

export interface OnboardingState {
  hasProjects: boolean;
  /** Null until the selected project's repositories have been read. */
  repoCount: number | null;
  agentCount: number;
  stageCount: number;
  stagesWithAgents: number;
  /**
   * Steps whose panel was opened from the walkthrough. Agents and the
   * pipeline arrive with Bento's defaults, so they count as the person's own
   * only once looked at.
   */
  reviewed: { agents: boolean; pipeline: boolean };
}

/** "defaults" is seeded by Bento but not yet looked at; null is unread. */
type StepDone = boolean | "defaults" | null;

function reviewedOr(ready: boolean, reviewed: boolean): StepDone {
  if (!ready) return false;
  return reviewed ? true : "defaults";
}

/**
 * The first run walkthrough. Each step opens the panel that already does the
 * job; the key step embeds the keys card. Shown while
 * `onboarding_walkthrough` is on: Skip and Finish turn it off on the server,
 * Escape only for this page load.
 */
export function OnboardingWalkthrough({
  client,
  mode,
  state,
  step,
  onStep,
  onNewProject,
  onOpenRepositories,
  onOpenAgents,
  onOpenPipeline,
  onDismiss,
  onDone,
}: {
  client: BentoClient;
  mode: "local" | "multi";
  state: OnboardingState;
  step: OnboardingStep;
  onStep: (step: OnboardingStep) => void;
  onNewProject: () => void;
  onOpenRepositories: () => void;
  onOpenAgents: () => void;
  onOpenPipeline: () => void;
  onDismiss: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  /** Null while unknown, so a slow status read does not claim GitHub is missing. */
  const [canPublish, setCanPublish] = useState<boolean | null>(null);
  /** Null until the keys card has read what is saved. */
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const onSecrets = useCallback((names: string[]) => setHasKey(hasProviderKey(names)), []);
  /** Connected subscriptions that need no reconnect; null until read. */
  const [subscriptions, setSubscriptions] = useState<number | null>(null);
  const [warning, setWarning] = useState(false);

  useEffect(() => {
    captureOnboardingWalkthroughShown(step);
  }, []);

  useEffect(() => {
    captureOnboardingStepViewed(step);
  }, [step]);

  useEffect(() => {
    let cancelled = false;
    void client
      .listAgentAccounts()
      .then((result) => {
        if (!cancelled) setSubscriptions(result.accounts.filter((account) => !account.reconnectRequired).length);
      })
      .catch(() => {
        if (!cancelled) setSubscriptions(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    void client
      .listSecrets()
      .then((result) => {
        if (!cancelled) setHasKey(hasProviderKey(result.secrets.map((secret) => secret.name)));
      })
      .catch(() => {
        if (!cancelled) setHasKey(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  // Read each time the dialog mounts, including on return from a settings
  // page or panel.
  useEffect(() => {
    let cancelled = false;
    void client
      .githubStatus()
      .then((status) => {
        if (!cancelled) setCanPublish(status.canPublish);
      })
      .catch(() => {
        if (!cancelled) setCanPublish(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const warningText = onboardingWarning(
    onboardingMissing({ hasProjects: state.hasProjects, repoCount: state.repoCount, hasKey, subscriptions }),
  );

  function requestFinish(intent: "completed" | "skipped") {
    if (intent === "completed") captureOnboardingFinishClicked(step);
    else captureOnboardingSkipClicked({ source: "walkthrough", step });
    if (warningText) setWarning(true);
    else void finish(intent);
  }

  async function finish(intent: "completed" | "skipped") {
    setBusy(true);
    try {
      await client.setOnboarding(false, { outcome: intent, source: "walkthrough" });
      toast.note(ONBOARDING_REENABLE_NOTE);
      onDone();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  const steps: {
    id: OnboardingStep;
    title: string;
    done: StepDone;
    body: string;
    action: { label: string; run: () => void } | null;
    hint?: string;
    content?: ReactNode;
  }[] = [
    {
      id: "repository",
      title: "Connect a repository",
      done: state.hasProjects ? (state.repoCount === null ? null : state.repoCount > 0) : false,
      body: state.hasProjects
        ? "Agents work in a checkout of your code. Add the repository this project builds, and every card on the board gets a branch of it."
        : "Agents work in a checkout of your code. Create a project and point it at the repository it builds. Every card on that board gets a branch of it.",
      action: state.hasProjects
        ? {
            label: "Add a repository",
            run: () => {
              captureOnboardingStepOpened("repository");
              onOpenRepositories();
            },
          }
        : {
            label: "New project",
            run: () => {
              captureOnboardingStepOpened("repository");
              onNewProject();
            },
          },
    },
    {
      id: "github",
      title: "Connect GitHub",
      done: canPublish,
      body:
        mode === "multi"
          ? "Connect your GitHub account and install the Bento GitHub App on your repositories. That is what lets agents push branches, open pull requests, and leave review comments on the code."
          : "Save a GitHub token so agents can push branches, open pull requests, and leave review comments on the code.",
      action: {
        label: "Open GitHub settings",
        run: () => {
          captureOnboardingStepOpened("github");
          window.location.assign("/settings?tab=github");
        },
      },
      hint: "You will come back to this step when you return to the board.",
    },
    {
      id: "providers",
      title: "Add a model provider",
      done: hasKey === true || (subscriptions ?? 0) > 0 ? true : hasKey,
      body: "Agents run on a model provider. Connect a subscription you already pay for (Claude, ChatGPT, or OpenCode Go), or save an API key for at least one provider: Anthropic for Claude Code, OpenAI for Codex, or any other provider your agents' models run on.",
      action: null,
      content: (
        <>
          <PersonalAgentAccounts client={client} compact onAccounts={setSubscriptions} />
          <ProviderKeysCard client={client} onSecrets={onSecrets} />
        </>
      ),
      hint: "Keys are stored encrypted and never shown again. A subscription is yours alone: only runs you start use it. You can change both later under Agents.",
    },
    {
      id: "agents",
      title: "Set up your agents",
      done: reviewedOr(state.agentCount > 0, state.reviewed.agents),
      body: "Agents are a coding harness paired with a model and skill. Each stage in the pipeline has an agent and will repeat their actions for every card that enters their stage.",
      action: {
        label: "Open agents",
        run: () => {
          captureOnboardingStepOpened("agents");
          onOpenAgents();
        },
      },
    },
    {
      id: "pipeline",
      title: "Shape your pipeline",
      done: reviewedOr(
        state.stageCount > 0 && state.stagesWithAgents === state.stageCount,
        state.reviewed.pipeline,
      ),
      body: "Pipeline defines your software development cycle. Define how your team ships features (i.e. product investigation, code spec, implementation, code review, QA).",
      action: state.hasProjects
        ? {
            label: "Open pipeline",
            run: () => {
              captureOnboardingStepOpened("pipeline");
              onOpenPipeline();
            },
          }
        : null,
      hint: state.hasProjects ? undefined : "Create a project first. Its pipeline arrives with it.",
    },
  ];

  const index = steps.findIndex((entry) => entry.id === step);
  const current = steps[index]!;
  const last = index === steps.length - 1;

  if (warning && warningText) {
    return (
      <OnboardingSkipWarning
        text={warningText}
        busy={busy}
        onKeep={() => setWarning(false)}
        onSkip={() => void finish("skipped")}
      />
    );
  }

  return (
    <Modal
      title="Welcome to Bento"
      description="Five steps take a card from an idea to a pull request. Do them now, or skip and come back later."
      onClose={onDismiss}
      large
      actions={
        <>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => requestFinish("skipped")}>
            Skip
          </button>
          <span className="onboarding-spacer" />
          {index > 0 && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => onStep(steps[index - 1]!.id)}
            >
              Back
            </button>
          )}
          {last ? (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => requestFinish("completed")}>
              {busy ? "Saving..." : "Finish"}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => onStep(steps[index + 1]!.id)}
            >
              Next
            </button>
          )}
        </>
      }
    >
      <ol className="onboarding-steps" aria-label="Onboarding steps">
        {steps.map((entry, i) => (
          <li key={entry.id}>
            <button
              type="button"
              className={`onboarding-step${entry.id === step ? " onboarding-step-on" : ""}`}
              aria-current={entry.id === step ? "step" : undefined}
              onClick={() => onStep(entry.id)}
            >
              <span
                className={`onboarding-step-mark${entry.done === true ? " onboarding-step-done" : entry.done === "defaults" ? " onboarding-step-defaults" : ""}`}
                aria-hidden="true"
              >
                {entry.done ? "✓" : i + 1}
              </span>
              <span>{entry.title}</span>
              {entry.done === true && <span className="visually-hidden"> (done)</span>}
              {entry.done === "defaults" && <span className="visually-hidden"> (using Bento's defaults)</span>}
            </button>
          </li>
        ))}
      </ol>

      <section className="onboarding-body" aria-live="polite">
        <h3 className="onboarding-title">
          {current.title}
          {current.done === true && <span className="onboarding-badge">Done</span>}
          {current.done === "defaults" && (
            <span className="onboarding-badge onboarding-badge-defaults">Using defaults</span>
          )}
        </h3>
        <p className="muted">{current.body}</p>
        {current.action && (
          <div className="actions">
            <button type="button" className={current.done === true ? "btn" : "btn btn-primary"} onClick={current.action.run}>
              {current.action.label}
            </button>
          </div>
        )}
        {current.content}
        {current.hint && <p className="muted onboarding-hint">{current.hint}</p>}
      </section>
    </Modal>
  );
}
