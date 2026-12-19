import { useEffect, useState } from "react";
import type { BentoClient } from "@bento/api-client";
import { ConfirmDialog } from "./PromptDialog.js";
import { Modal } from "./Modal.js";
import {
  authClient,
  useActiveOrganization,
  useListOrganizations,
  useSession,
  signOut,
} from "../auth-client.js";
import { useToast } from "./Toasts.js";
import { MASCOT_MAX_CARDS } from "../board-mascots.js";
import { useSetBetaTesters } from "../beta.js";

/** Roles are a comma separated string ("owner,admin"); parse like the server. */
function roleHasOwner(role: string): boolean {
  return role.split(",").map((part) => part.trim()).includes("owner");
}

/** Organizations this person still owns, which block account deletion. */
function useOwnedOrganizations(): { id: string; name: string }[] | null {
  const { data: session } = useSession();
  const { data: organizations } = useListOrganizations();
  const [owned, setOwned] = useState<{ id: string; name: string }[] | null>(null);

  useEffect(() => {
    const userId = session?.user.id;
    if (!userId) {
      setOwned([]);
      return;
    }
    if (!organizations) {
      setOwned(null);
      return;
    }
    let cancelled = false;
    void Promise.all(
      organizations.map(async (org) => {
        const full = await authClient.organization.getFullOrganization({
          query: { organizationId: org.id },
        });
        const members =
          (full.data as { members?: { userId: string; role: string }[] } | null)?.members ?? [];
        const role = members.find((member) => member.userId === userId)?.role ?? "";
        return roleHasOwner(role) ? { id: org.id, name: org.name } : null;
      }),
    ).then((rows) => {
      if (!cancelled) {
        setOwned(rows.filter((row): row is { id: string; name: string } => row !== null));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [organizations, session?.user.id]);

  return owned;
}

function ownedAccountMessage(names: string[]): string {
  if (names.length === 1) {
    return `You own ${names[0]}. Make someone else an owner first, or delete that organization.`;
  }
  return `You own ${names.join(", ")}. Make someone else an owner in each, or delete them, before you can delete your account.`;
}

/**
 * The person's own account: onboarding, mascot and beta switches, and the two
 * irreversible deletions. Local mode has no sign in or organizations, so only
 * the switches show there.
 */
export function AccountSettings({ client, mode }: { client: BentoClient; mode: "local" | "multi" }) {
  // Split rather than returned early below: the hooks there ask /api/auth,
  // which local mode does not mount, and a hook cannot be skipped once
  // called.
  if (mode === "local") {
    return (
      <>
        <OnboardingCard client={client} />
        <MascotsCard client={client} />
      </>
    );
  }
  return <MultiAccountSettings client={client} />;
}

function MultiAccountSettings({ client }: { client: BentoClient }) {
  const toast = useToast();
  const { data: session } = useSession();
  const { data: active } = useActiveOrganization();
  const ownedOrgs = useOwnedOrganizations();
  const [confirming, setConfirming] = useState<"none" | "account" | "organization">("none");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const role = (active as { members?: { userId: string; role: string }[] } | null)?.members?.find(
    (member) => member.userId === session?.user.id,
  )?.role;
  const isOwner = role ? roleHasOwner(role) : false;
  const ownsOrganizations = (ownedOrgs ?? []).length > 0;

  async function act(fn: () => Promise<{ error?: { message?: string } | null }>, success: string) {
    setBusy(true);
    setNotice("");
    try {
      const result = await fn();
      if (result.error) {
        toast.fail(result.error.message ?? "That did not work. Try again.");
        return;
      }
      setNotice(success);
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="muted">Both deletions below are permanent.</p>

      <OnboardingCard client={client} />
      <MascotsCard client={client} />
      <BetaFeaturesCard client={client} />

      <section className="section settings-card">
        <h3 className="settings-title">Signed in as</h3>
        {notice && <p className="muted">{notice}</p>}
        <p className="muted">
          {session?.user.name ? `${session.user.name}, ` : ""}
          {session?.user.email}
        </p>
        <div className="actions">
          <button className="btn" disabled={busy} onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </section>

      {active && (
        <section className="section settings-card">
          <h3 className="settings-title">Delete this organization</h3>
          <p className="muted">
            Deletes <strong>{active.name}</strong> and everything inside it: every project, board,
            card, agent, run transcript, and saved credential. Other members lose access at once.
            Any subscription is cancelled. This cannot be undone.
          </p>
          {!isOwner && <p className="muted">Only an owner can delete an organization.</p>}
          <div className="actions">
            <button
              className="btn btn-danger"
              disabled={busy || !isOwner}
              onClick={() => setConfirming("organization")}
            >
              Delete organization
            </button>
          </div>
        </section>
      )}

      <section className="section settings-card">
        <h3 className="settings-title">Delete your account</h3>
        <p className="muted">
          Removes your sign in and your membership of every team. Boards owned by a team you share
          stay with that team, so deleting your account does not delete their work. We email you a
          link to confirm before anything is removed.
        </p>
        {ownsOrganizations && ownedOrgs && (
          <p className="muted">{ownedAccountMessage(ownedOrgs.map((org) => org.name))}</p>
        )}
        <div className="actions">
          <button
            className="btn btn-danger"
            disabled={busy || ownedOrgs === null || ownsOrganizations}
            onClick={() => setConfirming("account")}
          >
            Delete account
          </button>
        </div>
      </section>

      {confirming === "organization" && active && (
        <DeleteOrganizationDialog
          name={active.name}
          onClose={() => setConfirming("none")}
          onConfirm={() =>
            act(async () => {
              const result = await authClient.organization.delete({ organizationId: active.id });
              if (!result.error) window.location.assign("/");
              return result;
            }, "Organization deleted.")
          }
        />
      )}

      {confirming === "account" && (
        <ConfirmDialog
          title="Delete your account?"
          description="We send a link to your address. The account is removed only once you open it, so nothing happens until you confirm from your inbox."
          confirmLabel="Email me the link"
          destructive
          onClose={() => setConfirming("none")}
          onConfirm={() =>
            act(
              () => authClient.deleteUser({ callbackURL: "/" }),
              "Check your inbox: the link there finishes the deletion.",
            )
          }
        />
      )}
    </>
  );
}

function OnboardingCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [walkthrough, setWalkthrough] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void client
      .getOnboarding()
      .then((row) => {
        if (!cancelled) setWalkthrough(row.walkthrough);
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.fail(err);
      });
    return () => {
      cancelled = true;
    };
  }, [client, toast]);

  async function change(next: boolean) {
    setBusy(true);
    try {
      const row = await client.setOnboarding(next, next ? undefined : { outcome: "skipped", source: "settings" });
      setWalkthrough(row.walkthrough);
      if (row.walkthrough) toast.note("The walkthrough opens the next time you visit the board.");
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Onboarding walkthrough</h3>
      <p className="muted">
        A short guide on the board through connecting a repository, connecting GitHub so agents can
        open pull requests and comment on code, and setting up your agents and pipeline.
      </p>
      <label className="gate-check">
        <input
          type="checkbox"
          checked={walkthrough === true}
          disabled={busy || walkthrough === null}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="gate-check-text">Show the onboarding walkthrough on the board</span>
      </label>
      {walkthrough === true && (
        <div className="actions">
          <a className="btn" href="/">
            Open it on the board
          </a>
        </div>
      )}
    </section>
  );
}

function MascotsCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [show, setShow] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void client
      .getMascots()
      .then((row) => {
        if (!cancelled) setShow(row.show);
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.fail(err);
      });
    return () => {
      cancelled = true;
    };
  }, [client, toast]);

  async function change(next: boolean) {
    setBusy(true);
    try {
      const row = await client.setMascots(next);
      setShow(row.show);
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Board mascots</h3>
      <p className="muted">
        The orange square and the blue rectangle stand in the corner of a quiet board ({MASCOT_MAX_CARDS} cards
        or fewer) and ask what to build next. Click them to add a card, or hover and press the x to put them
        away.
      </p>
      <label className="gate-check">
        <input
          type="checkbox"
          checked={show === true}
          disabled={busy || show === null}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="gate-check-text">Always show mascots</span>
      </label>
    </section>
  );
}

/** The person's beta switch, disabled when the open team does not allow beta. */
function BetaFeaturesCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const setBetaTesters = useSetBetaTesters();
  const [state, setState] = useState<{ enabled: boolean; allowed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void client
      .flags()
      .then((snapshot) => {
        if (!cancelled) setState(snapshot.betaFeatures ?? null);
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.fail(err);
      });
    return () => {
      cancelled = true;
    };
  }, [client, toast]);

  async function change(next: boolean) {
    setBusy(true);
    try {
      await client.setBetaFeatures(next);
      const snapshot = await client.flags();
      setState(snapshot.betaFeatures ?? null);
      setBetaTesters(snapshot.betaTesters);
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Beta features</h3>
      <label className="gate-check">
        <input
          type="checkbox"
          checked={state?.enabled === true}
          disabled={busy || state === null || !state.allowed}
          onChange={(e) => void change(e.target.checked)}
        />
        <span className="gate-check-text">Try beta and experimental features</span>
      </label>
      <p className="muted">Beta features can cause issues.</p>
      {state && !state.allowed && <p className="muted">Ask a team owner or admin to allow beta features.</p>}
    </section>
  );
}

/** The name has to be typed: the deletion takes the whole team. */
function DeleteOrganizationDialog({
  name,
  onClose,
  onConfirm,
}: {
  name: string;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const confirmed = typed.trim() === name;

  async function remove() {
    if (!confirmed || busy) return;
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Delete ${name}?`}
      description="Every project, card, agent, and credential in this organization goes with it, for everyone in it. Any subscription is cancelled. There is no undo."
      onClose={onClose}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" form="delete-organization" className="btn btn-danger" disabled={busy || !confirmed}>
            Delete this organization
          </button>
        </>
      }
    >
      <form
        id="delete-organization"
        onSubmit={(e) => {
          e.preventDefault();
          void remove();
        }}
      >
        <label className="field">
          <span className="label">Type the organization name to confirm</span>
          <input
            className="input"
            value={typed}
            placeholder={name}
            onChange={(e) => setTyped(e.target.value)}
            spellCheck={false}
            autoFocus
          />
        </label>
      </form>
    </Modal>
  );
}
