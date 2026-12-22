import { useEffect, useState } from "react";
import type {
  BentoClient,
  LinearConnection,
  LinearProjectOption,
  LinearTeamOption,
  Project,
} from "@bento/api-client";
import { useToast } from "./Toasts.js";
import { SettingsCardSkeleton } from "./Skeleton.js";

/**
 * One project's own settings, opened from the Projects tab. The Linear
 * connection status and team list load once here for both cards, with
 * "failed" kept distinct from "not connected".
 */
export function ProjectSettings({
  client,
  project,
  onBack,
  onChanged,
}: {
  client: BentoClient;
  project: Project;
  onBack: () => void;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState<LinearConnection | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [teams, setTeams] = useState<LinearTeamOption[]>([]);

  useEffect(() => {
    void client
      .linearStatus()
      .then((s) => {
        setStatus(s);
        setLoadFailed(false);
      })
      .catch(() => setLoadFailed(true));
  }, [client]);

  const connected = status?.connected ?? false;
  useEffect(() => {
    if (!connected) return;
    void client
      .listLinearTeams()
      .then(setTeams)
      .catch(() => setTeams([]));
  }, [client, connected]);

  return (
    <>
      <section className="section settings-card">
        <div className="settings-title-row">
          <h3 className="settings-title">{project.name}</h3>
          <button className="btn btn-ghost" onClick={onBack}>
            Back
          </button>
        </div>
        {project.localPath && <p className="muted">{project.localPath}</p>}
      </section>
      <SessionArchiveCard
        key={`${project.id}:${project.sessionAutoArchiveDays}`}
        client={client}
        project={project}
        onChanged={onChanged}
      />
      {/* Hidden when Linear is not connected: the toggle would do nothing. */}
      {status?.connected && (
        <InboundCard
          client={client}
          project={project}
          teams={teams}
          canManage={status.canManage}
          onChanged={onChanged}
        />
      )}
      <CreateIssuesCard
        client={client}
        project={project}
        status={status}
        loadFailed={loadFailed}
        teams={teams}
        onChanged={onChanged}
      />
    </>
  );
}

function SessionArchiveCard({ client, project, onChanged }: {
  client: BentoClient;
  project: Project;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [saved, setSaved] = useState(project.sessionAutoArchiveDays);
  const [value, setValue] = useState(String(saved));
  const [busy, setBusy] = useState(false);
  const days = Number(value);
  const valid = value !== "" && Number.isInteger(days) && days >= 0 && days <= 3650;

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Session auto-archive</h3>
      <p className="muted" id="session-archive-help">
        Move inactive sessions in this project to Archived. You can restore them at any time.
        Enter 0 to turn off auto-archiving.
      </p>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !valid || days === saved) return;
        setBusy(true);
        try {
          const updated = await client.updateProject(project.id, { sessionAutoArchiveDays: days });
          setSaved(updated.sessionAutoArchiveDays);
          onChanged();
        } catch (err) {
          toast.fail(err);
        } finally {
          setBusy(false);
        }
      }}>
        <label className="field">
          <span className="label">Days of inactivity</span>
          <input className="input" type="number" min={0} max={3650} step={1} required
            aria-describedby="session-archive-help" value={value} disabled={busy}
            onChange={(e) => setValue(e.target.value)} />
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy || !valid || days === saved}>Save</button>
      </form>
    </section>
  );
}

/**
 * Inbound: which Linear project feeds this one, and whether issues start the
 * pipeline.
 */
function InboundCard({
  client,
  project,
  teams,
  canManage,
  onChanged,
}: {
  client: BentoClient;
  project: Project;
  teams: LinearTeamOption[];
  canManage: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [linearProjects, setLinearProjects] = useState<LinearProjectOption[]>([]);

  const teamId = project.linearImportTeamId;
  useEffect(() => {
    if (!teamId) {
      setLinearProjects([]);
      return;
    }
    void client
      .listLinearProjects(teamId)
      .then(setLinearProjects)
      .catch(() => setLinearProjects([]));
  }, [client, teamId]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  const teamOptions = withSaved(teams, teamId, {
    key: project.linearImportTeamKey ?? "",
    name: project.linearImportTeamName ?? "the saved team",
  });
  const projectOptions = withSaved(linearProjects, project.linearImportProjectId, {
    name: project.linearImportProjectName ?? "the saved project",
  });

  const disabled = busy || !canManage;

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Issues from Linear</h3>
      <p className="muted">
        Open issues in the Linear project below become cards here. Start the pipeline and they go
        straight to the first stage; otherwise they wait in the backlog.
      </p>
      <div className="field">
        <h4 className="field-heading">Team</h4>
        <p className="muted">The team the Linear project belongs to.</p>
        <select
          className="input"
          value={teamId ?? ""}
          disabled={disabled}
          aria-label="Linear team cards come from"
          onChange={(e) =>
            void act(() =>
              client.setProjectLinearSettings(project.id, { importTeamId: e.target.value || null }),
            )
          }
        >
          <option value="">No team</option>
          {teamOptions.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
              {team.key ? ` (${team.key})` : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <h4 className="field-heading">Linear project</h4>
        <p className="muted">
          Only issues in this Linear project become cards. Until one is picked, nothing arrives
          here.
        </p>
        <select
          className="input"
          value={project.linearImportProjectId ?? ""}
          disabled={disabled || !teamId}
          aria-label="Linear project cards come from"
          onChange={(e) =>
            void act(() =>
              client.setProjectLinearSettings(project.id, {
                importLinearProjectId: e.target.value || null,
              }),
            )
          }
        >
          <option value="">No project</option>
          {projectOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      </div>
      <label className="gate-check">
        <input
          type="checkbox"
          checked={project.autoStartPipeline}
          disabled={busy}
          onChange={(e) => void act(() => client.updateProject(project.id, { autoStartPipeline: e.target.checked }))}
        />
        <span className="gate-check-text">Start the pipeline when an issue arrives from Linear.</span>
      </label>
    </section>
  );
}

/** Stored choice first when Linear omits it: an unmatched select is blank. */
function withSaved<T extends { id: string }>(
  options: T[],
  savedId: string | null,
  saved: Omit<T, "id">,
): T[] {
  if (!savedId || options.some((option) => option.id === savedId)) return options;
  return [{ ...saved, id: savedId } as T, ...options];
}

/**
 * Outbound: where this project's cards go in Linear, on unless turned off.
 * Both selects fall back to the name stored with the project when Linear
 * cannot be reached (`withSaved`).
 */
function CreateIssuesCard({
  client,
  project,
  status,
  loadFailed,
  teams,
  onChanged,
}: {
  client: BentoClient;
  project: Project;
  status: LinearConnection | null;
  loadFailed: boolean;
  teams: LinearTeamOption[];
  onChanged: () => void;
}) {
  const toast = useToast();
  const [linearProjects, setLinearProjects] = useState<LinearProjectOption[]>([]);
  const [busy, setBusy] = useState(false);

  const connected = status?.connected ?? false;

  const teamId = project.linearTeamId;
  useEffect(() => {
    if (!connected || !teamId) {
      setLinearProjects([]);
      return;
    }
    void client
      .listLinearProjects(teamId)
      .then(setLinearProjects)
      .catch(() => setLinearProjects([]));
  }, [client, connected, teamId]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  const intro = (
    <p className="muted">
      A card created here files a Linear issue, which then follows the card: its state changes as
      the card moves.
    </p>
  );

  if (loadFailed) {
    return (
      <section className="section settings-card">
        <h3 className="settings-title">Cards created in Bento</h3>
        {intro}
        <p className="error">
          Could not reach the server, so this cannot say whether Linear is connected.
        </p>
      </section>
    );
  }
  if (!status) return <SettingsCardSkeleton rows={3} />;
  if (!status.connected) {
    return (
      <section className="section settings-card">
        <h3 className="settings-title">Cards created in Bento</h3>
        {intro}
        <p className="muted">Linear is not connected yet. Connect it under Settings, then Linear.</p>
      </section>
    );
  }

  const mapped = status.mappings.some((m) => m.projectId === project.id);

  const teamOptions = withSaved(teams, teamId, {
    key: project.linearTeamKey ?? "",
    name: project.linearTeamName ?? "the saved team",
  });
  const projectOptions = withSaved(linearProjects, project.linearProjectId, {
    name: project.linearProjectName ?? "the saved project",
  });

  const disabled = busy || !status.canManage;

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Cards created in Bento</h3>
      {intro}
      <label className="gate-check">
        <input
          type="checkbox"
          checked={project.linearCreateIssues}
          disabled={disabled}
          onChange={(e) =>
            void act(() => client.setProjectLinearSettings(project.id, { createIssues: e.target.checked }))
          }
        />
        <span className="gate-check-text">File a Linear issue for every card created in this project.</span>
      </label>
      {project.linearCreateIssues && !mapped && !teamId && (
        <p className="muted">No team yet, so cards here file nothing. Pick one below.</p>
      )}
      <div className="field">
        <h4 className="field-heading">Team</h4>
        <p className="muted">
          The team new issues are filed in. A team mapped to this project wins over this choice.
        </p>
        <select
          className="input"
          value={teamId ?? ""}
          disabled={disabled}
          aria-label="Linear team for new issues"
          onChange={(e) =>
            void act(() => client.setProjectLinearSettings(project.id, { teamId: e.target.value || null }))
          }
        >
          <option value="">No team</option>
          {teamOptions.map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
              {team.key ? ` (${team.key})` : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <h4 className="field-heading">Linear project</h4>
        <p className="muted">
          The Linear project those issues join. Optional, and it applies to the team above only.
        </p>
        <select
          className="input"
          value={project.linearProjectId ?? ""}
          disabled={disabled || !teamId}
          aria-label="Linear project for new issues"
          onChange={(e) =>
            void act(() =>
              client.setProjectLinearSettings(project.id, { linearProjectId: e.target.value || null }),
            )
          }
        >
          <option value="">No project</option>
          {projectOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
