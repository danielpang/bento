import { useEffect, useState } from "react";
import type { BentoClient } from "@bento/api-client";
import { MISSING_REPOSITORY, ONBOARDING_REENABLE_NOTE, onboardingWarning } from "../onboarding.js";
import {
  captureOnboardingIntroShown,
  captureOnboardingIntroSkipped,
  captureOnboardingIntroStarted,
  captureOnboardingSkipClicked,
} from "../posthog.js";
import { OnboardingSkipWarning } from "./OnboardingSkipWarning.js";
import { useToast } from "./Toasts.js";

/**
 * What an account with no projects sees first while its walkthrough is on,
 * once per browser: the empty board fading in, and a choice. Skipping turns
 * the walkthrough off. Starting opens the walkthrough on top, with this
 * screen as its backdrop. Reduced motion skips the fade.
 */
export function OnboardingIntro({
  client,
  started,
  onStart,
  onSkipped,
}: {
  client: BentoClient;
  started: boolean;
  onStart: () => void;
  onSkipped: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState(false);

  useEffect(() => {
    if (!started) captureOnboardingIntroShown();
  }, [started]);

  async function skip() {
    setBusy(true);
    try {
      captureOnboardingSkipClicked({ source: "intro" });
      await client.setOnboarding(false, { outcome: "skipped", source: "intro" });
      captureOnboardingIntroSkipped();
      toast.note(ONBOARDING_REENABLE_NOTE);
      onSkipped();
    } catch (err) {
      toast.fail(err);
      setBusy(false);
    }
  }

  return (
    <section className="onboarding-intro" aria-labelledby="onboarding-intro-title" aria-hidden={started || undefined}>
      <div className="onboarding-intro-hero">
        <div className="empty-pipeline" aria-hidden="true">
          <span>Brief</span><span>Build</span><span>Review</span><span>Ship</span>
        </div>
        <h1 id="onboarding-intro-title">Your next feature starts here.</h1>
        <p>
          Connect a repository, describe the work, and let your agents take it through the pipeline.
          You decide when it moves forward.
        </p>
        <div className="onboarding-intro-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || started}
            onClick={() => {
              captureOnboardingIntroStarted();
              onStart();
            }}
            autoFocus
          >
            Start onboarding
          </button>
          <button type="button" className="btn onboarding-intro-skip" disabled={busy || started} onClick={() => setWarning(true)}>
            {busy ? "Saving..." : "Skip setup, use defaults"}
          </button>
        </div>
      </div>
      {warning && (
        <OnboardingSkipWarning
          text={onboardingWarning([MISSING_REPOSITORY]) ?? ""}
          busy={busy}
          onKeep={() => {
            setWarning(false);
            captureOnboardingIntroStarted();
            onStart();
          }}
          onSkip={() => void skip()}
          onClose={() => setWarning(false)}
        />
      )}
    </section>
  );
}
