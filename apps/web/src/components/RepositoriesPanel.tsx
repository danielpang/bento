import { useEffect, useState } from "react";
import { useDismissable } from "./ui.js";
import { RepositoryBrowse } from "./RepositoryBrowse.js";
import { useToast } from "./Toasts.js";
import { ConfirmDialog } from "./PromptDialog.js";
import { ConnectGitHubAccount } from "./GitHubIdentity.js";
import { RepoCardSkeleton, Skeleton } from "./Skeleton.js";
import { startIntegration, useDesktopIntegrationRevision } from "../desktop.js";
import { DesktopIntegrationNote } from "./DesktopIntegrationNote.js";
import type {
  BentoClient,
  GitHubConnection,
  GitHubInstallationOption,
  GitHubRepository,
  Repository,
} from "@bento/api-client";

/** The checkouts a project spans, opened from the topbar. */
export function RepositoriesPanel({
  client,
  projectId,
  onClose,
}: {
  client: BentoClient;
  projectId: string | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const revision = useDesktopIntegrationRevision();
  const panel = useDismissable<HTMLElement>(onClose);
  const [busy, setBusy] = useState(false);
  const [repos, setRepos] = useState<Repository[] | null>(null);
  const [newRepo, setNewRepo] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [github, setGitHub] = useState<GitHubConnection | null>(null);
  const [githubChecked, setGitHubChecked] = useState(false);
  const [available, setAvailable] = useState<GitHubRepository[]>([]);
  const [adoptable, setAdoptable] = useState<GitHubInstallationOption[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState("");
  const [removing, setRemoving] = useState<Repository | null>(null);
  /** The GitHub check failed, which is not the same as unconfigured. */
  const [githubUnknown, setGitHubUnknown] = useState(false);

  useEffect(() => {
    setRepos(null);
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    void client
      .listRepositories(projectId)
      .then(setRepos)
      .catch((err: unknown) => {
        toast.fail(err);
        setRepos([]);
      });
  }, [client, projectId, busy]);

  useEffect(() => {
    void client.githubStatus().then(async (status) => {
      setGitHub(status);
      setGitHubUnknown(false);
      setAvailable(status.connected ? await client.listGitHubRepositories() : []);
      // An installation approved from a request exists on GitHub with no
      // callback reaching Bento, so it is offered for adoption. Skipped
      // without a GitHub account attached, whose installations are what is
      // asked for.
      if (status.configured && !status.connected && status.canManage && status.identityLinked) {
        setAdoptable(await client.listGitHubInstallations().catch(() => []));
      } else {
        setAdoptable([]);
      }
    }).catch(() => {
      // Only a real failure lands here: every mode answers the status route.
      setGitHub(null);
      setGitHubUnknown(true);
    }).finally(() => setGitHubChecked(true));
  }, [client, busy, revision]);

  async function act<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    try {
      return await fn();
    } catch (err) {
      toast.fail(err);
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="drawer drawer-wide management-drawer repositories-drawer" role="dialog" aria-label="Repositories" ref={panel}>
      <header className="drawer-head">
        <div className="drawer-title-row">
          <h2 className="drawer-title">Repositories</h2>
          <button className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </header>

      <div className="drawer-body">

        {!projectId && <p className="muted">Create a project first.</p>}
        {projectId && (
          <section className="section">
            <div className="settings-title-row">
              <h3 className="settings-title">Project repositories</h3>
              {repos !== null && <span className="surface-count">{repos.length} connected</span>}
            </div>
            {repos === null ? (
              <>
                <RepoCardSkeleton />
                <RepoCardSkeleton />
              </>
            ) : (
              repos.map((repo, i) => (
              <div key={repo.id} className="repo-card">
                <div className="repo-card-head">
                  {/* The first repository is the main one, so the rows are numbered. */}
                  <span className="lane-ord">{String(i + 1).padStart(2, "0")}</span>
                  <span className="repo-card-name">{repo.name}</span>
                  {/* "primary", not "main", which beside a base branch field
                      reads as a branch name. */}
                  {i === 0 && <span className="chip chip-soft">primary</span>}
                  <button
                    className="btn btn-ghost"
                    disabled={busy || repos.length === 1}
                    title={repos.length === 1 ? "A project keeps at least one repository" : undefined}
                    onClick={() => setRemoving(repo)}
                    aria-label={`Remove ${repo.name}`}
                  >
                    Remove
                  </button>
                </div>
                <span className="repo-card-path" title={repo.localPath}>
                  {repo.localPath}
                </span>
                <RepositoryCommands
                  repo={repo}
                  busy={busy}
                  onSave={(commands) =>
                    act(() => client.updateRepository(projectId, repo.id, commands))
                  }
                />
              </div>
            ))
            )}
            <section className="section settings-card repository-add">
              <h3 className="settings-title">Add a repository</h3>
            {!githubChecked ? (
              <div className="skeleton-stack">
                <Skeleton height={12} width="70%" />
                <Skeleton height={36} />
              </div>
            ) : githubUnknown ? (
              <div className="actions">
                <p className="muted">
                  Could not check GitHub access. Retry once the server is reachable.
                </p>
                <button className="btn" disabled={busy} onClick={() => act(async () => {})}>
                  Retry
                </button>
              </div>
            ) : github?.configured ? (
              github.connected ? (
                <div className="actions">
                  <select
                    className="input"
                    value={selectedRepoId}
                    onChange={(e) => setSelectedRepoId(e.target.value)}
                    aria-label="GitHub repository"
                  >
                    <option value="">Choose a GitHub repository</option>
                    {available
                      .filter((candidate) => !(repos ?? []).some((repo) => repo.githubRepoId === String(candidate.id)))
                      .map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>{candidate.fullName}</option>
                      ))}
                  </select>
                  <BaseBranchInput
                    value={newBranch}
                    onChange={setNewBranch}
                    placeholder={available.find((repo) => String(repo.id) === selectedRepoId)?.defaultBranch}
                  />
                  <button
                    className="btn btn-primary"
                    disabled={busy || !selectedRepoId}
                    onClick={() =>
                      act(async () => {
                        const selected = available.find((repo) => String(repo.id) === selectedRepoId);
                        if (!selected) return;
                        await client.addRepository(projectId, {
                          githubRepoId: String(selected.id),
                          name: selected.name,
                          localPath: selected.fullName,
                          repoUrl: selected.url,
                          ...(newBranch.trim() ? { defaultBranch: newBranch.trim() } : {}),
                        });
                        setSelectedRepoId("");
                        setNewBranch("");
                      })
                    }
                  >
                    Add repository
                  </button>
                </div>
              ) : (
                <div className="actions">
                  <p className="muted">Connect GitHub and choose which repositories Bento may read and write.</p>
                  {github.canManage && (!github.identityLinked ? (
                    /*
                     * Bento binds an installation only for someone GitHub
                     * shows it to, so an account with no GitHub identity
                     * attaches one first.
                     */
                    <ConnectGitHubAccount status={github} returnTo="/" />
                  ) : (
                    <>
                      {/* An approved request first: the App is already
                          installed on GitHub and only needs adopting. */}
                      {adoptable.map((option) => (
                        <button
                          key={option.installationId}
                          className="btn btn-primary"
                          disabled={busy}
                          onClick={() => act(() => client.connectGitHubInstallation(option.installationId))}
                        >
                          Connect {option.accountLogin ?? "installation"}
                        </button>
                      ))}
                      <button
                        className={adoptable.length > 0 ? "btn" : "btn btn-primary"}
                        disabled={busy}
                        onClick={() => act(async () => {
                          await startIntegration("github", () => client.startGitHubInstall());
                        })}
                      >
                        Install GitHub App
                      </button>
                      <DesktopIntegrationNote />
                      <p className="muted">
                        If your GitHub organization requires approval, the install becomes a
                        request to its owners and appears here once approved. Everything else
                        keeps working in the meantime.
                      </p>
                    </>
                  ))}
                </div>
              )
            ) : (
              <div className="actions">
                <input
                  className="input"
                  placeholder="/path/to/another/checkout or ~/checkout"
                  value={newRepo}
                  onChange={(e) => setNewRepo(e.target.value)}
                  spellCheck={false}
                  aria-label="Repository path"
                  title="A full path, or one starting with ~ for the home of the machine the server runs on"
                />
                <RepositoryBrowse client={client} disabled={busy} onChoose={setNewRepo} />
                <BaseBranchInput value={newBranch} onChange={setNewBranch} />
                <button
                  className="btn btn-primary"
                  disabled={busy || !newRepo.trim()}
                  onClick={() =>
                    act(async () => {
                      const defaultBranch = newBranch.trim();
                      await client.addRepository(projectId, {
                        localPath: newRepo.trim(),
                        ...(defaultBranch ? { defaultBranch } : {}),
                      });
                      setNewRepo("");
                      setNewBranch("");
                    })
                  }
                >
                  Add repository
                </button>
              </div>
            )}
            </section>
          </section>
        )}

        {/* Removing a checkout changes what every future card works in, so it
            is confirmed. */}
        {removing && projectId && (
          <ConfirmDialog
            title={`Remove ${removing.name}?`}
            description="New cards stop checking it out, and stages lose the code they read from it. Pull requests already open are left alone."
            confirmLabel="Remove repository"
            destructive
            onClose={() => setRemoving(null)}
            onConfirm={async () => {
              await act(() => client.removeRepository(projectId, removing.id));
            }}
          />
        )}
      </div>
    </aside>
  );
}

/** Blank lets the server read the default from the checkout or GitHub. */
function BaseBranchInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <input
      className="input repo-branch-input"
      placeholder={placeholder ?? "Base branch"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      spellCheck={false}
      aria-label="Base branch"
      title="The branch cards start from and open pull requests against. Leave blank to use the repository's default."
    />
  );
}

/** The base branch and the two commands, editable in place, per repository. */
function RepositoryCommands({
  repo,
  busy,
  onSave,
}: {
  repo: Repository;
  busy: boolean;
  onSave: (commands: {
    setupCommand: string | null;
    testCommand: string | null;
    defaultBranch?: string;
  }) => Promise<Repository | undefined>;
}) {
  const [branch, setBranch] = useState(repo.defaultBranch);
  const [setup, setSetup] = useState(repo.setupCommand ?? "");
  const [test, setTest] = useState(repo.testCommand ?? "");
  // Saved values win when the server sends fresh ones, unless something is
  // being typed here.
  const branchDirty = branch.trim() !== repo.defaultBranch;
  const dirty = branchDirty || setup !== (repo.setupCommand ?? "") || test !== (repo.testCommand ?? "");

  return (
    <div className="repo-commands">
      <label className="field">
        <span className="label">Base branch</span>
        <span className="field-help">
          Cards start from it and open pull requests against it. Clear it to use the repository's default.
        </span>
        <input
          className="input repo-branch-input"
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder="main"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span className="label">Setup command</span>
        <span className="field-help">Install the runtime and dependencies in a fresh sandbox.</span>
        <textarea
          className="input textarea-grow repo-command-input"
          value={setup}
          onChange={(e) => setSetup(e.target.value)}
          placeholder={"curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs && npm ci"}
          spellCheck={false}
          rows={2}
        />
      </label>
      <label className="field">
        <span className="label">Test command</span>
        <textarea
          className="input textarea-grow repo-command-input"
          value={test}
          onChange={(e) => setTest(e.target.value)}
          placeholder="npm test"
          spellCheck={false}
          rows={2}
        />
      </label>
      <div className="actions">
        <button
          className="btn btn-primary"
          disabled={busy || !dirty}
          onClick={async () => {
            const saved = await onSave({
              setupCommand: setup.trim() || null,
              testCommand: test.trim() || null,
              ...(branchDirty ? { defaultBranch: branch.trim() } : {}),
            });
            // What the server stored, not what was typed: a cleared branch
            // comes back as the default it resolved to.
            if (saved) {
              setBranch(saved.defaultBranch);
              setSetup(saved.setupCommand ?? "");
              setTest(saved.testCommand ?? "");
            }
          }}
        >
          Save
        </button>
        {dirty && (
          <button
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => {
              setBranch(repo.defaultBranch);
              setSetup(repo.setupCommand ?? "");
              setTest(repo.testCommand ?? "");
            }}
          >
            Discard
          </button>
        )}
      </div>
    </div>
  );
}
