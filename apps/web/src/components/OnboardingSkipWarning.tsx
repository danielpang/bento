import { Modal } from "./Modal.js";

/**
 * Asked before the walkthrough or the intro is put away while Bento
 * knows a repository, or any way for agents to run, is missing: every
 * card's run would fail, so the person hears it now rather than from
 * the first failed run. Closing it only closes it, unless `onClose`
 * is left out, when it is the same as keeping on.
 */
export function OnboardingSkipWarning({
  text,
  busy,
  onKeep,
  onSkip,
  onClose,
}: {
  text: string;
  busy: boolean;
  onKeep: () => void;
  onSkip: () => void;
  onClose?: () => void;
}) {
  return (
    <Modal
      title="Bento won't work yet"
      description={text}
      onClose={onClose ?? onKeep}
      actions={
        <>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onSkip}>
            {busy ? "Saving..." : "Skip anyway"}
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onKeep} autoFocus>
            Keep setting up
          </button>
        </>
      }
    />
  );
}
