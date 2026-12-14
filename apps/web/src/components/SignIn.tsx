import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient, signIn, signUp } from "../auth-client.js";
import { BrandLockup } from "./BrandLockup.js";
import { desktop } from "../desktop.js";
import { GitHubIcon, GoogleIcon } from "./ProviderIcons.js";
import { withoutAutoProvider } from "../device-approval.js";

/**
 * Which social logins to offer, asked here when the caller does not already
 * know. Undefined while the server has not answered, null once it answered
 * nothing usable.
 */
function useSocialProviders(supplied?: { github: boolean; google: boolean }) {
  const [discovered, setDiscovered] = useState<{ github: boolean; google: boolean } | null | undefined>(undefined);
  useEffect(() => {
    if (supplied) return;
    void fetch("/api/health")
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { social?: { github: boolean; google: boolean } } | null) => {
        setDiscovered(body?.social ?? null);
      })
      .catch(() => setDiscovered(null));
  }, [supplied]);
  return supplied ?? discovered;
}

export function SignIn({
  social: supplied,
  initialMode = "in",
  initialEmail = "",
  lockEmail = false,
  callbackURL = "/",
  note,
  autoProvider,
}: {
  social?: { github: boolean; google: boolean };
  initialMode?: "in" | "up";
  initialEmail?: string;
  /** Locks the address: only the invited address can accept an invitation. */
  lockEmail?: boolean;
  /** Where to land after sign up, even via a verification mail or OAuth. */
  callbackURL?: string;
  note?: string;
  /** Go straight to this provider once (the desktop app's GitHub button). */
  autoProvider?: "github";
}) {
  const social = useSocialProviders(supplied);
  // Decided once per page, so StrictMode's second effect run never starts a
  // second OAuth redirect.
  const autoStarted = useRef(false);
  const [mode, setMode] = useState<"in" | "up">(initialMode);
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingEmail, setPendingEmail] = useState("");
  const [notice, setNotice] = useState("");
  const [forgot, setForgot] = useState(false);

  useEffect(() => {
    if (!autoProvider || autoStarted.current || social === undefined) return;
    autoStarted.current = true;
    window.history.replaceState(window.history.state, "", withoutAutoProvider(window.location.href));
    if (!social?.[autoProvider]) return;
    void startSocial(autoProvider);
  }, [autoProvider, social]);

  async function startSocial(provider: "github") {
    setError("");
    try {
      const result = await signIn.social({ provider, callbackURL });
      if (result?.error) setError(result.error.message || "Could not start sign in with GitHub. Try again.");
    } catch {
      setError("Could not start sign in with GitHub. Try again.");
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    // Both sign in and sign up carry it: signing in can also send a
    // verification mail, and better-auth defaults that link to the board.
    const result =
      mode === "in"
        ? await signIn.email({ email, password, callbackURL })
        : await signUp.email({ email, password, name: name || email, callbackURL });
    setBusy(false);
    if (!result.error) {
      // Signing up does not sign in: the address has to be confirmed first.
      if (mode === "up") setPendingEmail(email);
      return;
    }
    // An unconfirmed address gets its own screen instead of an error line.
    const message = result.error.message ?? "";
    if (result.error.status === 403 || /verif/i.test(message)) {
      setPendingEmail(email);
      return;
    }
    setError(message || "Sign in failed. Check your details and try again.");
  }

  async function resend() {
    setBusy(true);
    setNotice("");
    try {
      await authClient.sendVerificationEmail({ email: pendingEmail, callbackURL });
      setNotice("Sent. Check your inbox again, including the spam folder.");
    } catch {
      setNotice("Could not send it just now. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  async function requestReset(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    // The reset flow leaves the app, so the way back rides in the link:
    // ResetPassword reads returnTo.
    const redirectTo =
      callbackURL === "/" ? "/reset-password" : `/reset-password?returnTo=${encodeURIComponent(callbackURL)}`;
    const result = await authClient.requestPasswordReset({ email, redirectTo });
    setBusy(false);
    // The same answer either way: the form must not disclose whether an
    // address has an account.
    setNotice(
      result.error
        ? "Could not send the email just now. Try again in a moment."
        : "If that address has an account, a reset link is on its way.",
    );
  }

  if (desktop) {
    return <div className="center"><div className="card-panel">
      <div className="auth-head"><BrandLockup size="lg" /><h1>Sign in to Bento</h1></div>
      <p className="muted">Open Connection Settings and connect to sign in through your browser.</p>
      <button className="btn btn-primary" onClick={() => void desktop?.settings()}>Connection Settings</button>
    </div></div>;
  }

  if (pendingEmail) {
    return (
      <div className="center">
        <div className="card-panel">
          <div className="auth-head">
            <BrandLockup size="lg" />
            <h1>Confirm your email</h1>
          </div>
          {/* "Where you left off": the link follows callbackURL, which for an
              invitee is the invitation. */}
          <p className="muted">
            We sent a link to <strong>{pendingEmail}</strong>. Open it and you continue where you
            left off. Accounts stay locked until the address is confirmed.
          </p>
          {notice && <p className="muted">{notice}</p>}
          <button className="btn btn-block" disabled={busy} onClick={() => void resend()}>
            {busy ? "Sending..." : "Send it again"}
          </button>
          <p className="auth-foot">
            <button
              className="btn-link"
              onClick={() => {
                setPendingEmail("");
                setNotice("");
                setMode("in");
              }}
            >
              Back to sign in
            </button>
          </p>
        </div>
      </div>
    );
  }

  if (forgot) {
    return (
      <div className="center">
        <div className="card-panel">
          <div className="auth-head">
            <BrandLockup size="lg" />
            <h1>Reset your password</h1>
          </div>
          <p className="muted">Give us the address on the account and we will send a link to choose a new password.</p>
          <form onSubmit={requestReset} className="section">
            <label className="field">
              <span className="label">Email</span>
              <input
                className="input"
                type="email"
                required
                readOnly={lockEmail}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
              />
            </label>
            {notice && <p className="muted">{notice}</p>}
            <button className="btn btn-primary btn-block" type="submit" disabled={busy || !email}>
              {busy ? "Sending..." : "Send the link"}
            </button>
          </form>
          <p className="auth-foot">
            <button className="btn-link" onClick={() => { setForgot(false); setNotice(""); }}>
              Back to sign in
            </button>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="center">
      <div className="card-panel">
        <div className="auth-head">
          <BrandLockup size="lg" />
          <h1>{mode === "in" ? "Sign in" : "Create an account"}</h1>
          {/* The default tagline, unless the caller passes a note. */}
          <p className="muted">{note ?? "One card, one agent, one branch."}</p>
        </div>

        {/* Only providers the server has credentials for. */}
        {(social?.github || social?.google) && (
          <>
            <div className="auth-social">
              {social.github && (
                <button className="btn btn-block" onClick={() => signIn.social({ provider: "github", callbackURL })}>
                  <GitHubIcon />
                  Continue with GitHub
                </button>
              )}
              {social.google && (
                <button className="btn btn-block" onClick={() => signIn.social({ provider: "google", callbackURL })}>
                  <GoogleIcon />
                  Continue with Google
                </button>
              )}
            </div>
            <div className="divider">Or</div>
          </>
        )}

        <form onSubmit={submit} className="section">
          {mode === "up" && (
            <label className="field">
              <span className="label">Name</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            </label>
          )}
          <label className="field">
            <span className="label">Email</span>
            <input
              className="input"
              type="email"
              required
              readOnly={lockEmail}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
          </label>
          <label className="field">
            <span className="label">Password</span>
            <input
              className="input"
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "in" ? "current-password" : "new-password"}
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
            {busy ? "Working..." : mode === "in" ? "Sign in" : "Create an account"}
          </button>
        </form>

        <div className="auth-foot">
          <p>
            {mode === "in" ? "New here? " : "Already have an account? "}
            <button className="btn-link" onClick={() => setMode(mode === "in" ? "up" : "in")}>
              {mode === "in" ? "Create an account" : "Sign in"}
            </button>
          </p>
          {mode === "in" && (
            <p>
              <button className="btn-link" onClick={() => { setForgot(true); setError(""); }}>
                Forgot your password?
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
