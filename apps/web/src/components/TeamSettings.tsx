import { useEffect, useState } from "react";
import { ConfirmDialog } from "./PromptDialog.js";
import { ListRowsSkeleton, SettingsCardSkeleton } from "./Skeleton.js";
import type { BentoClient, TeamPolicy } from "@bento/api-client";
import { parseAllowedHosts } from "@bento/core";
import { authClient, useActiveOrganization, useListOrganizations } from "../auth-client.js";
import { useToast } from "./Toasts.js";
import { seatChangeNote, useBillingPlan } from "./billing-plan.js";
import { useSetBetaTesters } from "../beta.js";

interface Member {
  id: string;
  role: string;
  user: { id: string; name: string; email: string };
}

interface Invitation {
  id: string;
  email: string;
  role: string | null;
  status: string;
}

/** Whether a member is an owner. Roles are comma separated ("owner,admin"). */
function isOwner(member: Member): boolean {
  return member.role.split(",").map((r) => r.trim()).includes("owner");
}

const ROLES = [
  { id: "member", label: "Member", help: "Uses the boards: runs agents, approves cards." },
  { id: "admin", label: "Admin", help: "Everything a member can do, plus invites and credentials." },
  { id: "owner", label: "Owner", help: "Full control, including removing members and the organization itself." },
] as const;

/** Organizations and their members: create a team, invite people, change roles. */
export function TeamSettings({ client }: { client: BentoClient }) {
  const toast = useToast();
  const { data: organizations, isPending: orgsPending } = useListOrganizations();
  const { data: active } = useActiveOrganization();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<string>("member");
  const [newOrgName, setNewOrgName] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  /** Whether the member list failed to load, which is not an organization of one. */
  const [membersFailed, setMembersFailed] = useState(false);

  /** Everyone holding the owner role; the last one cannot be removed. */
  const owners = (members ?? []).filter(isOwner);
  const [removingMember, setRemovingMember] = useState<Member | null>(null);
  const [promoting, setPromoting] = useState<{ member: Member; role: string } | null>(null);
  /** The invitation awaiting seat-cost confirmation. Null without billing. */
  const [confirmingInvite, setConfirmingInvite] = useState<string | null>(null);

  const activeId = active?.id ?? null;
  const { plan: billing } = useBillingPlan(busy);
  // A seat is billed the moment the invitation exists, so the price of
  // one is something to say before the button, not after it.
  const inviteCost = billing ? seatChangeNote(billing, 1) : null;
  const removalCredit = billing ? seatChangeNote(billing, -1) : null;

  async function loadMembers() {
    if (!activeId) return;
    const full = await authClient.organization.getFullOrganization({ query: { organizationId: activeId } });
    const data = full.data as unknown as { members?: Member[]; invitations?: Invitation[] } | null;
    setMembers(data?.members ?? []);
    setInvitations((data?.invitations ?? []).filter((i) => i.status === "pending"));
  }

  useEffect(() => {
    setMembersFailed(false);
    setMembers(null);
    void loadMembers().catch(() => setMembersFailed(true));
  }, [activeId]);

  /** Sends the invitation; checks the organization itself. */
  function sendInvite(email: string) {
    const organizationId = activeId;
    if (!organizationId) return;
    return act(async () => {
      const result = await authClient.organization.inviteMember({
        email,
        role: inviteRole as "member" | "admin" | "owner",
        organizationId,
      });
      setInviteEmail("");
      return result;
    }, "Invitation sent");
  }

  async function act(
    fn: () => Promise<{ error?: { message?: string } | null }>,
    success: string,
    after?: () => void,
  ) {
    setBusy(true);
    setNotice("");
    try {
      const result = await fn();
      if (result.error) {
        toast.fail(result.error.message ?? "That did not work. Try again.");
        return;
      }
      setNotice(success);
      await loadMembers().catch(() => setMembersFailed(true));
      after?.();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
        <section className="section settings-card">
          <h3 className="settings-title">Organization</h3>
          {/* The picker swaps the whole workspace: board, agents and keys. */}
          <p className="muted">
            Boards, cards, agents, members, and stored credentials all belong to an organization.
            Switching changes which of them you see.
          </p>
          {/* Errors and confirmations sit inside the card that caused them. */}
          {notice && <p className="muted">{notice}</p>}
          {orgsPending ? (
            <ListRowsSkeleton rows={2} />
          ) : organizations && organizations.length > 0 ? (
            <label className="field">
              <span className="label">Current organization</span>
              <select
                className="select"
                value={activeId ?? ""}
                disabled={busy}
                onChange={(e) =>
                  act(
                    () => authClient.organization.setActive({ organizationId: e.target.value }),
                    "Switched organization",
                  )
                }
              >
                {organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="muted">You are not in an organization yet. Create one to share a board.</p>
          )}

          <h4 className="field-heading">New organization</h4>
          <p className="muted">Starts an empty board that you own, with no agents or credentials yet.</p>
          <div className="actions">
            <input
              className="input"
              placeholder="Name"
              value={newOrgName}
              onChange={(e) => setNewOrgName(e.target.value)}
              aria-label="New organization name"
            />
            <button
              className="btn"
              disabled={busy || !newOrgName.trim()}
              onClick={() =>
                act(async () => {
                  const name = newOrgName.trim();
                  // Slugs are unique across the instance, so retry a
                  // collision with a suffix.
                  let created = await authClient.organization.create({ name, slug: slugify(name) });
                  if (created.error) {
                    created = await authClient.organization.create({
                      name,
                      slug: `${slugify(name)}-${Math.random().toString(36).slice(2, 7)}`,
                    });
                  }
                  if (!created.error && created.data) {
                    await authClient.organization.setActive({ organizationId: created.data.id });
                  }
                  setNewOrgName("");
                  return created;
                }, "Organization created")
              }
            >
              Create
            </button>
          </div>
        </section>

        {activeId && (
          <>
            <section className="section settings-card">
              <h3 className="settings-title">Members</h3>
              {membersFailed ? (
                <p className="error">Could not load the members of this organization. Retry once the server is reachable.</p>
              ) : members === null ? (
                <ListRowsSkeleton rows={3} />
              ) : (
                members.length === 0 && <p className="muted">Just you so far.</p>
              )}
              {(members ?? []).map((m) => (
                <div key={m.id} className="gate-check">
                  <span className="gate-check-text">
                    <span className="gate-check-name">{m.user.name || m.user.email}</span>
                    <br />
                    {m.user.email}
                  </span>
                  <select
                    className="select"
                    value={m.role}
                    disabled={busy}
                    aria-label={`Role for ${m.user.name || m.user.email}`}
                    onChange={(e) => {
                      const role = e.target.value;
                      // Granting owner asks first: it can remove everyone
                      // else.
                      if (role === "owner") return setPromoting({ member: m, role });
                      void act(
                        () =>
                          authClient.organization.updateMemberRole({
                            memberId: m.id,
                            role: role as "member" | "admin" | "owner",
                            organizationId: activeId,
                          }),
                        `${m.user.name || m.user.email} is now ${role === "admin" ? "an admin" : "a member"}`,
                      );
                    }}
                  >
                    {ROLES.map((role) => (
                      <option key={role.id} value={role.id}>
                        {role.label}
                      </option>
                    ))}
                  </select>
                  {/* The server refuses to remove the last owner, so the row
                      says why. */}
                  <span className="member-action">
                    {isOwner(m) && owners.length <= 1 ? (
                      <span className="muted" title="An organization must keep an owner. Make someone else an owner first.">
                        Only owner
                      </span>
                    ) : (
                      <button
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() => setRemovingMember(m)}
                      >
                        Remove
                      </button>
                    )}
                  </span>
                </div>
              ))}
              <p className="muted">{ROLES.map((role) => `${role.label}: ${role.help}`).join(" ")}</p>

              {/* Inviting lives with the roster it grows. */}
              <h4 className="field-heading">Invite a teammate</h4>
              <div className="actions">
                <input
                  className="input"
                  type="email"
                  placeholder="teammate@example.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  aria-label="Email to invite"
                />
                <select
                  className="select"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value)}
                  aria-label="Role"
                >
                  {ROLES.map((role) => (
                    <option key={role.id} value={role.id}>
                      {role.label}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn-primary"
                  disabled={busy || !inviteEmail.trim()}
                  onClick={() => {
                    const email = inviteEmail.trim();
                    if (!email) return;
                    // A seat that costs money is confirmed first.
                    if (inviteCost) return setConfirmingInvite(email);
                    void sendInvite(email);
                  }}
                >
                  Invite
                </button>
              </div>
              {inviteCost && <p className="muted">Each person here holds a seat. {inviteCost}</p>}

              {invitations.length > 0 && (
                <div className="criteria-list">
                  {invitations.map((invite) => (
                    <div key={invite.id} className="criterion">
                      <span className="criterion-cmd">
                        {invite.email} ({invite.role ?? "member"}) waiting
                      </span>
                      <button
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() =>
                          act(
                            () => authClient.organization.cancelInvitation({ invitationId: invite.id }),
                            "Invitation cancelled",
                          )
                        }
                      >
                        Cancel
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <NetworkPolicyCard client={client} />
            <TeamBetaCard client={client} />

            {/* Agent credentials belong to the organization and are entered
                under Agents. */}
            <section className="section settings-card">
              <h3 className="settings-title">Agent credentials</h3>
              <p className="muted">
                This organization's model provider keys live under Agents, and its GitHub token on
                the GitHub tab here. Agents run on your keys, so nothing is billed to anyone else.
              </p>
              <div className="actions">
                <a className="btn" href="/">
                  Open the board, then Agents
                </a>
              </div>
            </section>

          </>
        )}

        {confirmingInvite && inviteCost && (
          <ConfirmDialog
            title={`Invite ${confirmingInvite}?`}
            description={`The seat is held as soon as the invitation goes out, whether or not it is accepted. ${inviteCost}`}
            confirmLabel="Invite and hold a seat"
            onClose={() => setConfirmingInvite(null)}
            onConfirm={() => sendInvite(confirmingInvite)}
          />
        )}

        {removingMember && activeId && (
          <ConfirmDialog
            title={`Remove ${removingMember.user.name || removingMember.user.email}?`}
            description={`They lose access to this organization's boards immediately. Work they already did stays on the cards.${removalCredit ? ` The seat is released. ${removalCredit}` : ""}`}
            confirmLabel="Remove member"
            destructive
            onClose={() => setRemovingMember(null)}
            onConfirm={() =>
              act(
                () =>
                  authClient.organization.removeMember({
                    memberIdOrEmail: removingMember.id,
                    organizationId: activeId,
                  }),
                "Member removed",
              )
            }
          />
        )}

        {promoting && activeId && (
          <ConfirmDialog
            title={`Make ${promoting.member.user.name || promoting.member.user.email} an owner?`}
            description="Owners can remove members, change anyone's role, and delete the organization. This cannot be undone by them refusing it."
            confirmLabel="Make owner"
            onClose={() => setPromoting(null)}
            onConfirm={() =>
              act(
                () =>
                  authClient.organization.updateMemberRole({
                    memberId: promoting.member.id,
                    role: "owner",
                    organizationId: activeId,
                  }),
                "Role updated",
              )
            }
          />
        )}
    </>
  );
}

/**
 * The team's network lock and its allowlist. Opt in, fail closed. The
 * allowlist is offered only where the lock runs on Modal; removing an MCP
 * endpoint here removes it from every run.
 */
function NetworkPolicyCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [state, setState] = useState<TeamPolicy | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);

  useEffect(() => {
    void client
      .getTeamPolicy()
      .then(setState)
      .catch(() => setState(null))
      .finally(() => setReady(true));
  }, [client]);

  if (!ready) return <SettingsCardSkeleton rows={2} />;
  if (!state) return null;

  const stored = state.allowedHosts ?? [];
  const text = draft ?? stored.join("\n");
  const parsed = parseAllowedHosts(text.split(/[\n,]/));
  const unchanged = "hosts" in parsed && parsed.hosts.join("\n") === stored.join("\n");

  async function save(change: () => Promise<Pick<TeamPolicy, "restrictNetwork" | "allowedHosts">>): Promise<boolean> {
    setBusy(true);
    try {
      const row = await change();
      setState((current) => (current ? { ...current, ...row } : current));
      return true;
    } catch (err) {
      toast.fail(err);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveHosts() {
    if (!("hosts" in parsed)) return;
    const hosts = parsed.hosts;
    if (await save(() => client.setTeamAllowedHosts(hosts))) {
      setDraft(null);
      toast.note("Saved");
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Agent network access</h3>
      <p className="muted">Agents can reach the internet from their sandbox unless you block it.</p>
      {!state.supported && (
        <p className="muted">
          This cannot be turned on until the server has BENTO_SANDBOX_RESTRICTED_NETWORK.
        </p>
      )}
      <label className="gate-check">
        <input
          type="checkbox"
          checked={state.restrictNetwork}
          disabled={busy || !state.canEdit || (!state.supported && !state.restrictNetwork)}
          onChange={(e) => {
            const next = e.target.checked;
            void save(() => client.setTeamPolicy(next));
          }}
        />
        <span className="gate-check-text">Block network access for this team's agents.</span>
      </label>
      {state.restrictNetwork && state.customHosts && (
        <label className="field">
          <span className="label">Allowed sites</span>
          <textarea
            className="input skill-input"
            rows={4}
            placeholder={"registry.npmjs.org\n*.example.com"}
            value={text}
            disabled={busy || !state.canEdit}
            onChange={(e) => setDraft(e.target.value)}
          />
          <span className="muted">One per line. *.example.com covers subdomains.</span>
          <span className="muted">Team MCP servers you enable are added here. Remove any you don't want.</span>
          {"errors" in parsed &&
            parsed.errors.map((error) => (
              <span key={error} className="error">
                {error}
              </span>
            ))}
        </label>
      )}
      {state.restrictNetwork && state.customHosts && state.canEdit && (
        <div className="actions">
          <button className="btn" disabled={busy || unchanged || "errors" in parsed} onClick={() => void saveHosts()}>
            Save
          </button>
        </div>
      )}
      {!state.canEdit && <p className="muted">Only an owner or admin can change this.</p>}
    </section>
  );
}

/** Whether members may turn on beta features; each still opts in under Account. */
function TeamBetaCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const setBetaTesters = useSetBetaTesters();
  const [state, setState] = useState<{ allowed: boolean; canEdit: boolean } | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client
      .getTeamBeta()
      .then(setState)
      .catch(() => setState(null))
      .finally(() => setReady(true));
  }, [client]);

  if (!ready) return <SettingsCardSkeleton rows={2} />;
  if (!state) return null;

  async function toggle(next: boolean) {
    setBusy(true);
    try {
      const row = await client.setTeamBeta(next);
      setState((current) => (current ? { ...current, allowed: row.allowed } : current));
      setBetaTesters((await client.flags()).betaTesters);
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
          checked={state.allowed}
          disabled={busy || !state.canEdit}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <span className="gate-check-text">Allow beta features</span>
      </label>
      <p className="muted">Members can then turn on beta and experimental features in Settings, Account.</p>
      {!state.canEdit && <p className="muted">Only an owner or admin can change this.</p>}
    </section>
  );
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || `org-${Date.now()}`
  );
}
