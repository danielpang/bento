import { useState, type FormEvent } from "react";
import { authClient } from "../auth-client.js";
import { internalPath } from "../internal-path.js";
import { BrandLockup } from "./BrandLockup.js";

/** The other end of the reset email; the token is in the address. */
export function ResetPassword() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token") ?? "";
  /**
   * Where to go once the password works, threaded through the reset email
   * (usually an invitation). Only a path inside this app is honoured, decided
   * by internalPath: an off-origin link right after a credential change would
   * be a phishing hand-off.
   */
  const returnTo = internalPath(params.get("returnTo"), window.location.origin);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const result = await authClient.resetPassword({ newPassword: password, token });
    setBusy(false);
    if (result.error) {
      setError(
        result.error.message ??
          "That link is no longer valid. Ask for a new one from the sign in page.",
      );
      return;
    }
    setDone(true);
  }

  return (
    <div className="center">
      <div className="card-panel">
        <div className="auth-head">
          <BrandLockup size="lg" />
          <h1>Choose a new password</h1>
        </div>

        {!token ? (
          <>
            <p className="error">This link is missing its token, so it cannot reset anything.</p>
            <a className="btn btn-primary" href="/">
              Back to sign in
            </a>
          </>
        ) : done ? (
          <>
            <p className="muted">Your password is changed. Sign in with it now.</p>
            <a className="btn btn-primary" href={returnTo}>
              Go to sign in
            </a>
          </>
        ) : (
          <form onSubmit={submit} className="section">
            <label className="field">
              <span className="label">New password</span>
              <input
                className="input"
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                autoFocus
              />
              <span className="muted">At least 8 characters.</span>
            </label>
            {error && <p className="error">{error}</p>}
            <button className="btn btn-primary" type="submit" disabled={busy || password.length < 8}>
              {busy ? "Saving..." : "Save the password"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
