import * as Tabs from "@radix-ui/react-tabs";
import { useCallback, useEffect, useState } from "react";
import { AGENT_CREDENTIALS } from "@bento/core";
import { ConfirmDialog } from "./PromptDialog.js";
import { SecretField } from "./SecretField.js";
import { SettingsCardSkeleton, Skeleton } from "./Skeleton.js";
import type { BentoClient } from "@bento/api-client";
import { TabScroll } from "./TabScroll.js";
import { useToast } from "./Toasts.js";
import { PROVIDER_TABS } from "../provider-tabs.js";

export { PROVIDER_TABS };

/**
 * The credential cards, shared by every panel that offers them. Model
 * provider keys sit with the agents, the GitHub token in settings. Each card
 * owns its own fetch and errors.
 */

interface Secret {
  id: string;
  name: string;
  hint?: string | null;
  scope?: "user" | "org";
}

/** A load failure is kept distinct from "nothing saved". */
function useSecrets(client: BentoClient) {
  const [secrets, setSecrets] = useState<Secret[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [canShareWithOrg, setCanShareWithOrg] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const result = await client.listSecrets();
      setSecrets(result.secrets);
      setCanManage(result.canManageOrg ?? result.canManage);
      setCanShareWithOrg(result.canShareWithOrg ?? false);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { secrets, canManage, canShareWithOrg, loadFailed, reload };
}

export function ProviderKeysCard({
  client,
  onSecrets,
}: {
  client: BentoClient;
  onSecrets?: (names: string[]) => void;
}) {
  const toast = useToast();
  const { secrets, canManage, canShareWithOrg, loadFailed, reload } = useSecrets(client);
  useEffect(() => {
    if (secrets) onSecrets?.(secrets.map((secret) => secret.name));
  }, [secrets, onSecrets]);
  const [tab, setTab] = useState<(typeof PROVIDER_TABS)[number]["id"]>("anthropic");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<{ name: string; id: string } | null>(null);

  const [shareWithOrg, setShareWithOrg] = useState(false);
  const scope = shareWithOrg && canShareWithOrg ? "org" : "user";
  const mayEdit = scope === "user" || canManage;

  const active = PROVIDER_TABS.find((entry) => entry.id === tab) ?? PROVIDER_TABS[0];

  if (secrets === null) {
    return loadFailed ? (
      <section className="section settings-card">
        <h3 className="settings-title">Model provider keys</h3>
        <p className="error">
          Could not load saved keys, so this cannot show which are set. Retry once the server is
          reachable.
        </p>
      </section>
    ) : (
      <SettingsCardSkeleton rows={3} />
    );
  }

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Model provider keys</h3>
      <p className="muted">
        Keys are encrypted and personal by default. Your stage runs use your keys first; shared keys serve other runs. A personal key uses only your own endpoint settings.
      </p>
      {loadFailed && (
        <p className="error">
          Could not load saved keys, so this cannot show which are set. Retry once the server is
          reachable.
        </p>
      )}
      {/* Only the live panel is rendered, so one Content carries the active provider. */}
      {/* Radix hands back a plain string; the values are this list's own ids,
          so the narrowing is safe. */}
      <Tabs.Root
        value={active.id}
        onValueChange={(next) => setTab(next as (typeof PROVIDER_TABS)[number]["id"])}
      >
        <TabScroll active={active.id}>
          <Tabs.List className="tab-row" aria-label="Model providers">
            {PROVIDER_TABS.map((entry) => {
              const isSet = secrets.some((secret) => secret.name === entry.keys[0]);
              return (
                <Tabs.Trigger
                  key={entry.id}
                  value={entry.id}
                  data-tab={entry.id}
                  className={`tab${entry.id === active.id ? " tab-on" : ""}`}
                >
                  <span className="tab-dot" data-set={isSet || undefined} aria-hidden="true" />
                  {entry.label}
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>
        </TabScroll>
        <Tabs.Content value={active.id} className="section tab-panel">
          {canShareWithOrg && <label className="gate-check">
            <input type="checkbox" checked={shareWithOrg} disabled={busy} onChange={(e) => setShareWithOrg(e.target.checked)} />
            <span>Shared organization key</span>
          </label>}
          <p className="muted">{scope === "user" ? "Saving for you only. Teammates cannot use or manage your keys." : "Saving for all members of the current organization. Only share credentials licensed for team use."}</p>
          {active.keys.map((keyName) => {
        const credential = AGENT_CREDENTIALS.find((entry) => entry.name === keyName);
        const saved = secrets.find((secret) => secret.name === keyName && (secret.scope ?? "org") === scope);
        const shared = scope === "user" ? secrets.find((secret) => secret.name === keyName && (secret.scope ?? "org") === "org") : undefined;
        const isBaseUrl = keyName.endsWith("_BASE_URL");
        const value = inputs[keyName] ?? "";
        return (
          <div key={keyName} className="field">
            {/* A heading, not a label: it names the group below it rather than
                one control. */}
            <h4 className="field-heading">{isBaseUrl ? "Base URL (optional)" : scope === "user" ? "Personal API key" : "Shared organization key"}</h4>
            {saved ? (
              <div className="criterion">
                <span className="criterion-cmd">Saved {saved.hint ?? ""}</span>
                {mayEdit && (
                  <button
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => setRemoving({ name: keyName, id: saved.id })}
                  >
                    Remove
                  </button>
                )}
              </div>
            ) : (
              <p className="muted">
                {isBaseUrl ? "Not set: requests go to the provider directly." : "Not set."}
              </p>
            )}
            {mayEdit ? (
              <SecretField
                value={value}
                onChange={(next) => setInputs((current) => ({ ...current, [keyName]: next }))}
                onSubmit={() =>
                  void act(async () => {
                    await client.createSecret({ name: keyName, value: value.trim(), scope });
                    setInputs((current) => ({ ...current, [keyName]: "" }));
                  })
                }
                label={keyName}
                placeholder={isBaseUrl ? "https://openrouter.ai/api/v1" : "Paste the key"}
                submitLabel={saved ? "Replace" : "Save"}
                busy={busy}
                secret={credential?.secret !== false}
              />
            ) : (
              <p className="muted">
                Only owners and admins can change credentials. Ask an owner to save this key.
              </p>
            )}
            {shared && <div className="criterion">
              <span className="muted">Shared organization key available {shared.hint ?? ""}. {saved ? "Your personal API key takes priority." : "Used when you have no personal API key for this provider."}</span>
              {canManage && <button className="btn btn-ghost" disabled={busy} onClick={() => setRemoving({ name: keyName, id: shared.id })}>Remove shared</button>}
            </div>}
            {credential && <p className="muted">{credential.help}</p>}
          </div>
            );
          })}
        </Tabs.Content>
      </Tabs.Root>

      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          description="Saved values are never shown again, so you would need to paste it fresh. Agents on this provider stop running until one is here."
          confirmLabel="Remove"
          destructive
          onClose={() => setRemoving(null)}
          onConfirm={() => act(() => client.deleteSecret(removing.id))}
        />
      )}
    </section>
  );
}

export function GitHubTokenCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const { secrets, canManage, loadFailed, reload } = useSecrets(client);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);

  if (secrets === null) {
    return loadFailed ? (
      <section className="section settings-card">
        <h3 className="settings-title">GitHub</h3>
        <p className="error">
          Could not load saved credentials, so this cannot say whether a token is set.
        </p>
      </section>
    ) : (
      <SettingsCardSkeleton rows={3} />
    );
  }

  const saved = secrets.find((secret) => secret.name === "GITHUB_TOKEN");

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">GitHub</h3>
      <p className="muted">
        Pushes branches and opens pull requests, using a fine grained token with Contents and Pull
        requests write access that stays on the server.
      </p>
      {loadFailed ? (
        <p className="error">Could not load saved credentials, so this cannot say whether a token is set.</p>
      ) : saved ? (
        <div className="criterion">
          <span className="criterion-cmd">Token saved {saved.hint ?? ""}</span>
          {canManage && (
            <button className="btn btn-ghost" disabled={busy} onClick={() => setRemoving(true)}>
              Remove
            </button>
          )}
        </div>
      ) : (
        <p className="muted">No token saved yet, so creating a pull request will refuse.</p>
      )}
      {canManage ? (
        <SecretField
          value={value}
          onChange={setValue}
          onSubmit={() =>
            void act(async () => {
              await client.createSecret({ name: "GITHUB_TOKEN", value: value.trim() });
              setValue("");
            })
          }
          label="GitHub token"
          placeholder="github_pat_..."
          submitLabel={saved ? "Replace token" : "Save token"}
          busy={busy}
        />
      ) : (
        <p className="muted">
          Only owners and admins can change credentials. Ask an owner to save this token.
        </p>
      )}

      <StageNotesSetting client={client} />

      {removing && saved && (
        <ConfirmDialog
          title="Remove the GitHub token?"
          description="Pull requests can no longer be opened or updated until a new one is saved. Stages set to create a pull request will say so when they run."
          confirmLabel="Remove token"
          destructive
          onClose={() => setRemoving(false)}
          onConfirm={() => act(() => client.deleteSecret(saved.id))}
        />
      )}
    </section>
  );
}

/**
 * Whether Bento's stage write-ups ride along into pull requests. Off by
 * default. The write-ups stay on the branch either way, because each stage
 * reads the last one's output there.
 */
function StageNotesSetting({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [include, setInclude] = useState<boolean | null>(null);
  const [canManage, setCanManage] = useState(true);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client
      .githubSettings()
      .then((settings) => {
        setInclude(settings.includeStageNotesInPr);
        setCanManage(settings.canManage);
      })
      // An older server has no such route, so no switch is shown.
      .catch(() => setInclude(null))
      .finally(() => setReady(true));
  }, [client]);

  if (!ready) {
    return (
      <div className="field" aria-busy="true">
        <Skeleton height={14} width="78%" />
      </div>
    );
  }
  if (include === null) return null;

  async function choose(next: boolean) {
    setBusy(true);
    const previous = include;
    setInclude(next);
    try {
      await client.setGitHubSettings({ includeStageNotesInPr: next });
    } catch (err) {
      setInclude(previous);
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field">
      <label className="gate-check">
        <input
          type="checkbox"
          checked={include}
          disabled={busy || !canManage}
          onChange={(e) => void choose(e.target.checked)}
        />
        <span className="gate-check-text">Include Bento's stage write-ups in pull requests</span>
      </label>
      <p className="muted">
        Stage write-ups are committed under docs/bento/ but kept out of pull requests unless this is
        on.
      </p>
      {!canManage && <p className="muted">Only an owner or admin can change this.</p>}
    </div>
  );
}

/**
 * The template every pull request Bento opens is described with. Agents fill
 * it in; a pull request opened before one has shows it for a person to fill.
 */
export function PullRequestTemplateCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [saved, setSaved] = useState<string | null>(null);
  const [fallback, setFallback] = useState("");
  const [draft, setDraft] = useState("");
  const [canManage, setCanManage] = useState(true);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client
      .githubSettings()
      .then((settings) => {
        if (settings.pullRequestTemplate === undefined) return;
        setSaved(settings.pullRequestTemplate);
        setDraft(settings.pullRequestTemplate);
        setFallback(settings.defaultPullRequestTemplate ?? "");
        setCanManage(settings.canManage);
      })
      // An older server has no template, so no card is shown.
      .catch(() => setSaved(null))
      .finally(() => setReady(true));
  }, [client]);

  if (!ready) return <SettingsCardSkeleton rows={4} />;
  if (saved === null) return null;

  const dirty = draft.trim() !== saved.trim();
  const isDefault = saved.trim() === fallback.trim();

  async function save(next: string | null) {
    setBusy(true);
    try {
      const result = await client.setGitHubSettings({ pullRequestTemplate: next });
      const stored = result.pullRequestTemplate ?? next ?? fallback;
      setSaved(stored);
      setDraft(stored);
      toast.note(next === null ? "Pull requests use Bento's template again." : "Pull requests use this template from the next run.");
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Pull request description</h3>
      <p className="muted">
        Agents fill in this template when they describe the pull requests Bento opens. Markdown.
      </p>
      <label className="field">
        <span className="label">Template</span>
        <textarea
          className="input skill-input pr-template-input"
          rows={8}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={busy || !canManage}
          spellCheck={false}
          aria-label="Pull request description template"
        />
      </label>
      {canManage ? (
        <div className="actions">
          <button className="btn btn-primary" disabled={busy || !dirty || !draft.trim()} onClick={() => void save(draft)}>
            Save template
          </button>
          {dirty && (
            <button className="btn" disabled={busy} onClick={() => setDraft(saved)}>
              Discard
            </button>
          )}
          {!isDefault && !dirty && (
            <button className="btn btn-ghost" disabled={busy} onClick={() => void save(null)}>
              Use Bento's template
            </button>
          )}
        </div>
      ) : (
        <p className="muted">Only an owner or admin can change this.</p>
      )}
    </section>
  );
}

type MachineSettings = Awaited<ReturnType<BentoClient["getMachineSettings"]>>;

/** Commit attribution. Local mode only; renders nothing on a shared server. */
export function GitIdentityCard({ client }: { client: BentoClient }) {
  const toast = useToast();
  const [machine, setMachine] = useState<MachineSettings | null>(null);
  const [ready, setReady] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const settings = await client.getMachineSettings();
      if (settings.mode !== "local") {
        setMachine(null);
        return;
      }
      setMachine(settings);
      setName(settings.gitAuthorName ?? "");
      setEmail(settings.gitAuthorEmail ?? "");
    } catch {
      // An older server has no such route, so no field is shown.
      setMachine(null);
    } finally {
      setReady(true);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!ready) return <SettingsCardSkeleton rows={3} />;
  if (!machine) return null;

  const dirty = name !== (machine.gitAuthorName ?? "") || email !== (machine.gitAuthorEmail ?? "");

  async function save() {
    setBusy(true);
    try {
      await client.setGitIdentity({ gitAuthorName: name, gitAuthorEmail: email });
      toast.note("Agent commits will use this identity from the next run.");
      await load();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Commit identity</h3>
      <p className="muted">The name and email on commits your agents make.</p>
      {/* What a commit would actually say: this machine's git config stands in
          when the fields are blank, then the sandbox image's placeholder. */}
      <p className="muted">
        {machine.gitIdentity
          ? `Commits are currently attributed to ${machine.gitIdentity.name} <${machine.gitIdentity.email}>.`
          : "Commits are currently attributed to Bento Agent <no-reply@usebento.ai>."}
      </p>
      <label className="field">
        <span className="label">Name</span>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ada Lovelace"
          disabled={busy}
          autoComplete="name"
        />
      </label>
      <label className="field">
        <span className="label">Email</span>
        <input
          className="input"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="ada@example.com"
          disabled={busy}
          autoComplete="email"
          spellCheck={false}
        />
      </label>
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || !dirty} onClick={() => void save()}>
          Save identity
        </button>
        {dirty && (
          <button
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => {
              setName(machine.gitAuthorName ?? "");
              setEmail(machine.gitAuthorEmail ?? "");
            }}
          >
            Discard
          </button>
        )}
      </div>
      <p className="muted">Leave both blank to fall back to this machine's own git config.</p>
    </section>
  );
}
