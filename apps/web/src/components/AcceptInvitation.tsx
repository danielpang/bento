import { useEffect, useState } from "react";
import { authClient, useSession } from "../auth-client.js";
import { teamDisplayName } from "../team-name.js";
import { BrandLockup } from "./BrandLockup.js";
import { CenteredPanelSkeleton, Skeleton } from "./Skeleton.js";
import { SignIn } from "./SignIn.js";

type Phase = "checking" | "ready" | "accepting" | "accepted" | "declined" | "error";

/**
 * Who an invitation is for, readable before sign in (better-auth's
 * get-invitation needs a session). userExists decides whether the page opens
 * on sign up or sign in.
 */
interface InvitationPreview {
  email: string;
  organizationName: string;
  userExists: boolean;
}

/** "missing" is a 404; "failed" is a request that failed, not a verdict. */
type PreviewState = "loading" | "missing" | "failed" | InvitationPreview;

const MISSING_CODE_MESSAGE = "This link is missing its invitation code. Ask for a new invitation.";
const DEAD_INVITATION_MESSAGE =
  "This invitation is no longer valid. It may have expired, been cancelled, or been sent to a different email address.";
const LOOKUP_FAILED_MESSAGE = "Could not check this invitation just now. Check the connection, then try again.";
const ACTION_FAILED_MESSAGE = "Could not finish that just now. Check the connection, then try again.";

/** better-auth's answer when the session's address is not the invited one. */
const NOT_THE_RECIPIENT = "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION";

/** The affordances are flags, never inferred from the message text. */
interface Problem {
  message: string;
  canRetry?: boolean;
  canSignOut?: boolean;
}

/**
 * Tells failures apart by code and status, not by better-auth's sentence. The
 * client answers { error } for every non-2xx instead of throwing, so a 502
 * must not read as a spent invitation.
 */
function invitationProblem(
  error: { code?: string; status?: number; message?: string },
  signedInAs?: string,
): Problem {
  if (error.code === NOT_THE_RECIPIENT) {
    return {
      message: signedInAs
        ? `This invitation was sent to a different address. You are signed in as ${signedInAs}.`
        : "This invitation was sent to a different address than the one you are signed in with.",
      canSignOut: true,
    };
  }
  // Not a verdict on the invitation: the server failed, was busy, or never
  // answered.
  const status = error.status ?? 0;
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    return { message: LOOKUP_FAILED_MESSAGE, canRetry: true };
  }
  return { message: DEAD_INVITATION_MESSAGE };
}

export function AcceptInvitation() {
  const { data: session, isPending } = useSession();
  const invitationId = new URLSearchParams(window.location.search).get("id") ?? "";
  const [phase, setPhase] = useState<Phase>("checking");
  const [organizationName, setOrganizationName] = useState("this team");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [preview, setPreview] = useState<PreviewState>("loading");
  const [attempt, setAttempt] = useState(0);
  const [social, setSocial] = useState<{ github: boolean; google: boolean } | undefined>(undefined);
  /**
   * Whether the session has ever resolved. The session hook goes pending on
   * every refetch, and blanking the screen then unmounts SignIn and loses its
   * "confirm your email" step.
   */
  const [sessionSettled, setSessionSettled] = useState(false);

  useEffect(() => {
    if (!isPending) setSessionSettled(true);
  }, [isPending]);

  // The preview is public and keyed by the URL alone, so it starts at mount
  // instead of waiting behind the session request.
  useEffect(() => {
    if (!invitationId) return;
    let cancelled = false;
    setPreview("loading");
    void fetch(`/api/invitation-preview?id=${encodeURIComponent(invitationId)}`)
      .then(async (res) => {
        if (cancelled) return;
        if (res.ok) setPreview((await res.json()) as InvitationPreview);
        else if (res.status === 404) setPreview("missing");
        else setPreview("failed");
      })
      .catch(() => {
        if (!cancelled) setPreview("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [invitationId, attempt]);

  // Fetched in parallel with the preview so the OAuth buttons do not pop in
  // late.
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/health")
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { social?: { github: boolean; google: boolean } } | null) => {
        if (!cancelled && body?.social) setSocial(body.social);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (isPending || !session) return;
    // Only the first look. Accepting triggers a session refetch, which would
    // rerun this against a spent invitation and replace the success screen
    // with an error.
    if (phase !== "checking") return;
    if (!invitationId) {
      setPhase("error");
      setProblem({ message: MISSING_CODE_MESSAGE });
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const result = await authClient.organization.getInvitation({ query: { id: invitationId } });
        if (cancelled) return;
        if (result.error) {
          setPhase("error");
          setProblem(invitationProblem(result.error, session.user.email));
          return;
        }
        setOrganizationName((result.data as { organizationName?: string })?.organizationName ?? "the organization");
        setPhase("ready");
      } catch {
        // A thrown lookup is a connection problem and must not strand the
        // page on "checking".
        if (!cancelled) {
          setPhase("error");
          setProblem({ message: LOOKUP_FAILED_MESSAGE, canRetry: true });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPending, session, invitationId, phase]);

  if (isPending && !sessionSettled) return <CenteredPanelSkeleton />;

  if (!session) {
    if (!invitationId) return <InvitationProblem message={MISSING_CODE_MESSAGE} />;
    if (preview === "loading") return <CenteredPanelSkeleton />;
    if (preview === "missing") return <InvitationProblem message={DEAD_INVITATION_MESSAGE} />;
    if (preview === "failed") {
      return <InvitationProblem message={LOOKUP_FAILED_MESSAGE} onRetry={() => setAttempt((n) => n + 1)} />;
    }
    return (
      <SignIn
        social={social}
        initialMode={preview.userExists ? "in" : "up"}
        initialEmail={preview.email}
        // Only the invited address can accept, so the field is locked.
        lockEmail
        callbackURL={`/accept-invitation?id=${encodeURIComponent(invitationId)}`}
        note={`You were invited to join "${teamDisplayName(preview.organizationName)}".`}
      />
    );
  }

  async function decide(accept: boolean) {
    setPhase("accepting");
    try {
      const result = accept
        ? await authClient.organization.acceptInvitation({ invitationId })
        : await authClient.organization.rejectInvitation({ invitationId });
      if (result.error) {
        setPhase("error");
        setProblem(invitationProblem(result.error, session?.user.email));
        return;
      }
      if (!accept) {
        setPhase("declined");
        return;
      }
      // Best effort: the membership already exists, so failing to make it the
      // active organization is not a failed join.
      const orgId = (result.data as { invitation?: { organizationId?: string } })?.invitation?.organizationId;
      if (orgId) {
        await authClient.organization.setActive({ organizationId: orgId }).catch(() => undefined);
      }
      setPhase("accepted");
    } catch {
      // A throw is the connection, not an answer, and must not leave the page
      // on "Joining...".
      setPhase("error");
      setProblem({ message: ACTION_FAILED_MESSAGE, canRetry: true });
    }
  }

  async function signOutAndRetry() {
    try {
      await authClient.signOut();
    } finally {
      // Reloaded so the page reopens on the invitation with the sign in form
      // and the invited address filled in.
      window.location.reload();
    }
  }

  if (phase === "error") {
    // Never an empty card: an error with no detail reads as a dead
    // invitation.
    const shown = problem ?? { message: DEAD_INVITATION_MESSAGE };
    return (
      <InvitationProblem
        message={shown.message}
        onRetry={shown.canRetry ? () => setPhase("checking") : undefined}
        onSignOut={shown.canSignOut ? () => void signOutAndRetry() : undefined}
      />
    );
  }

  return (
    <div className="center">
      <div className="card-panel card-panel-centered">
        <div className="auth-head">
          <BrandLockup size="lg" />
          <h1>Join {teamDisplayName(organizationName)}</h1>
        </div>

        {phase === "checking" && (
          <div className="skeleton-stack" aria-busy="true">
            <Skeleton height={12} width="90%" />
            <Skeleton height={36} />
            <Skeleton height={36} />
          </div>
        )}

        {(phase === "ready" || phase === "accepting") && (
          <>
            <p className="muted">You were invited to work on this team's boards.</p>
            <div className="actions actions-centered">
              <button className="btn btn-primary" disabled={phase === "accepting"} onClick={() => decide(true)}>
                {phase === "accepting" ? "Joining..." : "Accept"}
              </button>
              <button className="btn" disabled={phase === "accepting"} onClick={() => decide(false)}>
                Decline
              </button>
            </div>
          </>
        )}

        {phase === "accepted" && (
          <>
            <p className="muted">You are in.</p>
            <button className="btn btn-primary" onClick={() => (window.location.href = "/")}>
              Go to the board
            </button>
          </>
        )}

        {phase === "declined" && (
          <>
            <p className="muted">Declined. Nothing was shared with you.</p>
            <div className="actions actions-centered">
              <a className="btn" href="/">
                Open Bento
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function InvitationProblem({
  message,
  onRetry,
  onSignOut,
}: {
  message: string;
  onRetry?: () => void;
  /**
   * Offered when the session is the problem: social sign in carries no
   * address constraint, so an invitee can arrive signed in as somebody else
   * and never see a sign in form.
   */
  onSignOut?: () => void;
}) {
  return (
    <div className="center">
      <div className="card-panel card-panel-centered">
        <div className="auth-head">
          <BrandLockup size="lg" />
          <h1>Join a team</h1>
        </div>
        <p className="error">{message}</p>
        <div className="actions actions-centered">
          {onRetry && (
            <button className="btn btn-primary" onClick={onRetry}>
              Try again
            </button>
          )}
          {onSignOut && (
            <button className="btn btn-primary" onClick={onSignOut}>
              Sign out and use another account
            </button>
          )}
          <a className="btn" href="/">
            Open Bento
          </a>
        </div>
      </div>
    </div>
  );
}
