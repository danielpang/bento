import {
  type AnyPgColumn,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { CUSTOM_PROVIDER_PROTOCOLS, type CatalogProvider } from "@bento/core";
import { organization, user } from "./identity.js";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** The creator. Kept for attribution; access is decided by the org. */
  ownerId: text("owner_id")
    .notNull()
    .references(() => user.id),
  /** Owning organization. Null in local mode, which has no orgs. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** For the single repo case and GitHub gates. Mirrors the first repositories row. */
  repoUrl: text("repo_url"),
  defaultBranch: text("default_branch").notNull().default("main"),
  localPath: text("local_path"),
  githubRepoId: text("github_repo_id"),
  githubInstallationId: text("github_installation_id"),
  /** "runner" holds runs for a machine that claims them, such as a laptop. */
  executor: text("executor", { enum: ["server", "runner"] }).notNull().default("server"),
  /**
   * "auto" on every row. Null (deployment default) or a provider name (a pin)
   * is only for an operator to set by hand.
   */
  sandboxProvider: text("sandbox_provider", { enum: ["auto", "sprite", "modal", "docker"] }).default("auto"),
  /** Whether a Linear issue enters the first stage instead of the backlog. */
  autoStartPipeline: boolean("auto_start_pipeline").notNull().default(false),
  /** 0 turns off automatic session archiving. */
  sessionAutoArchiveDays: integer("session_auto_archive_days").notNull().default(30),
  /** Whether a card created here files a Linear issue. */
  linearCreateIssues: boolean("linear_create_issues").notNull().default(true),
  /**
   * Where those issues go. No team means nothing is filed. Key and name are
   * kept so settings need not call Linear.
   */
  linearTeamId: text("linear_team_id"),
  linearTeamKey: text("linear_team_key"),
  linearTeamName: text("linear_team_name"),
  linearProjectId: text("linear_project_id"),
  linearProjectName: text("linear_project_name"),
  /** Every open issue in this Linear project becomes a card here. */
  linearImportTeamId: text("linear_import_team_id"),
  linearImportTeamKey: text("linear_import_team_key"),
  linearImportTeamName: text("linear_import_team_name"),
  linearImportProjectId: text("linear_import_project_id"),
  linearImportProjectName: text("linear_import_project_name"),
  ...timestamps,
});

/** A project can span repositories, each a worktree at /workspace/<name>. */
export const repositories = pgTable(
  "repositories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Directory name inside the workspace. Unique within the project. */
    name: text("name").notNull(),
    localPath: text("local_path").notNull(),
    repoUrl: text("repo_url"),
    /** GitHub repository id used to narrow installation tokens. */
    githubRepoId: text("github_repo_id"),
    defaultBranch: text("default_branch").notNull().default("main"),
    position: integer("position").notNull().default(0),
    /** Shell run once in a fresh sandbox, which has git and the agent CLIs only. */
    setupCommand: text("setup_command"),
    /** Shell the agent is told to run to prove its work. Bento never runs it. */
    testCommand: text("test_command"),
    ...timestamps,
  },
  (t) => [uniqueIndex("repositories_project_name_idx").on(t.projectId, t.name)],
);

export const pipelines = pgTable("pipelines", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  ...timestamps,
});

export const agentProfiles = pgTable("agent_profiles", {
  id: uuid("id").primaryKey().defaultRandom(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => user.id),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  cli: text("cli", {
    enum: ["claude-code", "codex", "cursor", "opencode", "pi", "pool", "dsh", "antigravity", "muse", "fx", "fake"],
  }).notNull(),
  model: text("model").notNull(),
  /** The agent's instructions, fed into every stage prompt it runs. */
  skill: text("skill"),
  permissionPreset: text("permission_preset").notNull().default("sandboxed-full"),
  extraArgs: jsonb("extra_args").$type<string[]>().notNull().default([]),
  /** Names of secrets to inject as env vars; values live in the secrets table. */
  envRefs: jsonb("env_refs").$type<string[]>().notNull().default([]),
  ...timestamps,
});

export const stages = pgTable(
  "stages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    defaultAgentProfileId: uuid("default_agent_profile_id").references(() => agentProfiles.id),
    gateType: text("gate_type", { enum: ["manual", "auto"] }).notNull().default("manual"),
    gateCriteria: jsonb("gate_criteria").$type<unknown[]>().notNull().default([]),
    /** Whether a successful run here pushes the branch and opens the pull request. */
    createPr: boolean("create_pr").notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex("stages_pipeline_slug_idx").on(t.pipelineId, t.slug)],
);

/** Per organization policy. A row exists only once a team has chosen something. */
export const organizationPolicies = pgTable("organization_policies", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Agents reach only what the deployment allows. Needs a restricted network. */
  restrictNetwork: boolean("restrict_network").notNull().default(false),
  /** Extra hosts a restricted run may reach (parseAllowedHosts). Modal only. */
  allowedHosts: text("allowed_hosts").array().notNull().default(sql`'{}'::text[]`),
  /** Whether docs/bento/ write-ups go into pull requests. They stay on the branch. */
  includeStageNotesInPr: boolean("include_stage_notes_in_pr").notNull().default(false),
  /** The team's pull request description template. Null is Bento's default. */
  pullRequestTemplate: text("pull_request_template"),
  ...timestamps,
});

export const features = pgTable(
  "features",
  {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  pipelineId: uuid("pipeline_id")
    .notNull()
    .references(() => pipelines.id),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  status: text("status", {
    enum: ["backlog", "active", "gated", "done", "cancelled"],
  })
    .notNull()
    .default("backlog"),
  currentStageId: uuid("current_stage_id").references(() => stages.id),
  /** The lane a person filed the card under on a manual board. Starts nothing. */
  boardStageId: uuid("board_stage_id").references(() => stages.id, { onDelete: "set null" }),
  boardPosition: numeric("board_position").notNull().default("0"),
  branchName: text("branch_name"),
  /**
   * Checked out for a run that follows a merged pull request. It becomes
   * branchName once something changes on it; until then the card stays on
   * the merged branch.
   */
  followUpBranch: text("follow_up_branch"),
  /** The first repository's pull request, mirrored from feature_pull_requests. */
  prNumber: integer("pr_number"),
  /** The commit Bento last pushed, by branch then repository URL: the lease the next push holds. */
  pushedHeads: jsonb("pushed_heads").$type<Record<string, Record<string, string>>>().notNull().default({}),
  /**
   * The card this was split from, meaning only "that card spawned this one".
   * No cascade: deleting a parent with children is refused. The write path
   * keeps both in one project.
   */
  parentId: uuid("parent_id").references((): AnyPgColumn => features.id),
  /**
   * A session started from the Sessions tab, with no stage. Moving it into a
   * stage makes it an ordinary card, so ask `isSessionCard`, not this column
   * alone.
   */
  standalone: boolean("standalone").notNull().default(false),
  /**
   * "coordinator" is a project's chat: a session that is never a card, so it
   * stays off the board, Sessions and analytics. Ask `isCoordinatorCard`.
   */
  kind: text("kind", { enum: ["card", "coordinator"] }).notNull().default("card"),
  /** The project whose coordinator started this session. */
  coordinatorId: uuid("coordinator_id").references((): AnyPgColumn => projectCoordinators.id, { onDelete: "set null" }),
  /** The chat that started it, which hears how its turns end. */
  projectSessionId: uuid("project_session_id").references((): AnyPgColumn => projectSessions.id, { onDelete: "set null" }),
  /** What its coordinator already heard: the newest turn, failed run and question reported. */
  coordinatorTold: jsonb("coordinator_told")
    .$type<{ eventId?: number; runId?: string; questionId?: string }>()
    .notNull()
    .default({}),
  /** The browser its agents may use: Bento's own panel, the person's browser, or none. A thread takes its chat's choice when it starts. */
  browser: text("browser", { enum: ["bento", "own"] }),
  /** Sessions lists the card only under Archived when set. */
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  ...timestamps,
  },
  // Postgres does not index FK columns. Boards read by project, groups by
  // parent.
  (t) => [index("features_project_idx").on(t.projectId), index("features_parent_idx").on(t.parentId)],
);

/**
 * A project's chat settings, shared by every chat in it (`project_sessions`).
 * A row exists once the project's chat page was opened.
 */
export const projectCoordinators = pgTable(
  "project_coordinators",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** The agent a new chat starts on. Null: nobody has chosen yet. */
    coordinatorProfileId: uuid("coordinator_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    /** The agent every new thread runs on. Null: the coordinator's. */
    threadProfileId: uuid("thread_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    /** Standing rules for the coordinator and every thread's brief. Read fresh on each run. */
    instructions: text("instructions"),
    maxThreads: integer("max_threads").notNull().default(10),
    /** What the project is for, told to the coordinator and every thread. */
    goal: text("goal"),
    links: jsonb("links").$type<{ title: string; url: string }[]>().notNull().default([]),
    /** Notes the coordinator and the person keep, given to every new session. */
    memory: text("memory"),
    /** When a person last edited the memory. */
    memoryEditedAt: timestamp("memory_edited_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("project_coordinators_project_idx").on(t.projectId)],
);

/** One coordinator chat in a project: its card (`kind = 'coordinator'`) and its agent session's state. */
export const projectSessions = pgTable(
  "project_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    featureId: uuid("feature_id")
      .notNull()
      .references((): AnyPgColumn => features.id, { onDelete: "cascade" }),
    /** The agent that runs this chat. */
    coordinatorProfileId: uuid("coordinator_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    /** Coordinator turns since a person last wrote. Past the ceiling, reports wait for the person. */
    unattendedTurns: integer("unattended_turns").notNull().default(0),
    /** When the coordinator's current agent session began. Null: with its first run. */
    sessionSince: timestamp("session_since", { withTimezone: true }),
    /** What the coordinator's session wrote for the one that replaces it. */
    summary: text("summary"),
    summaryAt: timestamp("summary_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("project_sessions_feature_idx").on(t.featureId), index("project_sessions_project_idx").on(t.projectId)],
);

/** A reference file a person gave the project. Bytes are in the artifact store; this row is the authority. */
export const projectFiles = pgTable(
  "project_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mime: text("mime").notNull().default("application/octet-stream"),
    sizeBytes: integer("size_bytes").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("project_files_name_idx").on(t.projectId, t.name)],
);

/** One pull request per repository a feature changed. */
export const featurePullRequests = pgTable(
  "feature_pull_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    featureId: uuid("feature_id")
      .notNull()
      .references(() => features.id, { onDelete: "cascade" }),
    /** Kept when the repository leaves, so an open pull request keeps its record. */
    repositoryId: uuid("repository_id").references(() => repositories.id, { onDelete: "set null" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Denormalized so a row still names its repository after a removal. */
    repoUrl: text("repo_url").notNull(),
    /**
     * Part of the key: a card starts a new branch after a merge and keeps
     * every pull request, so the live one is found by its current branch.
     */
    branch: text("branch").notNull(),
    number: integer("number").notNull(),
    url: text("url").notNull(),
    /**
     * The commit Bento last pushed: the lease for the next force push. Null
     * falls back to the remote's head at push time.
     */
    headSha: text("head_sha"),
    /** As GitHub last said: "open", "merged" or "closed" (closed without merging). */
    state: text("state").notNull().default("open"),
    /** "passed", "pending" or "failed", for an open one. Null until read. */
    checks: text("checks"),
    /** "clean" or "conflicted", for an open one. Null when GitHub has not said. */
    mergeable: text("mergeable"),
    title: text("title"),
    stateCheckedAt: timestamp("state_checked_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("feature_pull_requests_feature_repo_branch_idx").on(t.featureId, t.repoUrl, t.branch)],
);

/** A feature's stage moves and status changes in one ordered log, told apart by kind. */
export const featureEvents = pgTable(
  "feature_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    featureId: uuid("feature_id")
      .notNull()
      .references(() => features.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["stage_moved", "status_changed"] }).notNull(),

    fromStageId: uuid("from_stage_id").references(() => stages.id),
    /** Null means the backlog, or the end of the pipeline. */
    toStageId: uuid("to_stage_id").references(() => stages.id),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),

    /** Distinguishes direction, which stage ids alone do not. */
    trigger: text("trigger", {
      enum: ["manual", "manual_back", "gate_auto", "gate_auto_back", "agent_run", "linear_auto", "system"],
    }).notNull(),
    actorUserId: text("actor_user_id").references(() => user.id),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    /** Why, when there is a why: which criterion failed, and so on. */
    detail: jsonb("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("feature_events_feature_at_idx").on(t.featureId, t.at),
    // Partial: the spend page reads each done card's latest completion event.
    index("feature_events_completions_idx")
      .on(t.featureId, t.at)
      .where(sql`${t.kind} = 'status_changed' and ${t.toStatus} = 'done'`),
    check(
      "feature_events_kind_shape",
      sql`(${t.kind} = 'stage_moved' and ${t.fromStatus} is null and ${t.toStatus} is null)
        or (${t.kind} = 'status_changed' and ${t.toStatus} is not null)`,
    ),
  ],
);


export const sandboxes = pgTable("sandboxes", {
  generation: integer("generation").notNull().default(1),
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  featureId: uuid("feature_id").references(() => features.id, { onDelete: "set null" }),
  /**
   * The swarm and task this machine was made for. Nulled, not cascaded: the
   * row still names a machine to clean up.
   */
  swarmId: uuid("swarm_id").references((): AnyPgColumn => swarms.id, { onDelete: "set null" }),
  swarmTaskId: uuid("swarm_task_id").references((): AnyPgColumn => swarmTasks.id, { onDelete: "set null" }),
  provider: text("provider", { enum: ["docker"] }).notNull(),
  externalId: text("external_id").notNull(),
  status: text("status", {
    enum: ["provisioning", "ready", "busy", "hibernated", "destroyed"],
  })
    .notNull()
    .default("provisioning"),
  workdir: text("workdir").notNull().default("/workspace"),
  /** Hash of the setup commands already run here. A changed hash reinstalls. */
  setupFingerprint: text("setup_fingerprint"),
  imageRef: text("image_ref"),
  /**
   * The machine's shape at provision time, so config changes never reprice
   * past hours. Null on local drivers.
   */
  size: text("size"),
  /**
   * The snapshot this machine was put away at. Not agent_runs.checkpoint_id,
   * which is a run's rollback point.
   */
  checkpointId: text("checkpoint_id"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  ...timestamps,
},
  /** One machine, one row: run-executor's `onConflictDoNothing()` relies on it. */
  (t) => [uniqueIndex("sandboxes_external_id_idx").on(t.externalId)],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Null on a swarm run. A check holds exactly one of featureId and swarmId. */
  featureId: uuid("feature_id").references(() => features.id, { onDelete: "cascade" }),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  /** Null on a swarm run. The run tenant trigger requires one on every card run. */
  stageId: uuid("stage_id").references(() => stages.id),
  swarmId: uuid("swarm_id").references((): AnyPgColumn => swarms.id, { onDelete: "cascade" }),
  /** Null for a run on the whole swarm: the planner and the resolver. */
  swarmTaskId: uuid("swarm_task_id").references((): AnyPgColumn => swarmTasks.id, { onDelete: "cascade" }),
  /** Deleting an agent deletes its runs. feature_events only loses the link. */
  agentProfileId: uuid("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "cascade" }),
  sandboxId: uuid("sandbox_id").references(() => sandboxes.id),
  /**
   * The provider that ran this, after any "auto" fallback. Kept here because
   * a remade machine rewrites the sandboxes row. Null if it never
   * provisioned.
   */
  sandboxProvider: text("sandbox_provider"),
  /**
   * Who asked for this run. Null for gate-started stages and judges. Nulled,
   * not cascaded, so hours survive a deleted account.
   */
  startedBy: text("started_by").references(() => user.id, { onDelete: "set null" }),
  status: text("status", {
    enum: ["queued", "starting", "running", "succeeded", "failed", "cancelled"],
  })
    .notNull()
    .default("queued"),
  prompt: text("prompt").notNull(),
  /** What the transcript opens with when it is not the prompt: a thread shows what the person asked, not its brief and rules. */
  shownPrompt: text("shown_prompt"),
  /**
   * Files sent with a session's first message, waiting in the artifact store
   * until the run has a workspace to put them in. Cleared once placed.
   */
  inputFiles: jsonb("input_files").$type<{ name: string; mime: string; key: string }[]>(),
  /** Which board. `role` cannot say (both have judges). No default, on purpose. */
  type: text("type", { enum: ["pipeline", "swarm"] }).notNull(),
  /**
   * The job within the board. "rebase" republishes the branch whatever the
   * stage's publish setting. A column, never a prompt-prefix test: the prompt
   * is user-reachable. A check ties values to `type`.
   */
  role: text("role", {
    enum: ["stage", "judge", "rebase", "planner", "subplanner", "worker", "resolver"],
  })
    .notNull()
    .default("stage"),
  /** Copied from the project when the run is created. */
  executor: text("executor", { enum: ["server", "runner"] }).notNull().default("server"),
  /** Sandbox snapshot taken before this run, for rolling it back. */
  checkpointId: text("checkpoint_id"),
  claimedBy: text("claimed_by"),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  /**
   * The process driving this run (an id minted at boot, never a machine id)
   * and its heartbeat, which is the lease (orchestrator/run-ownership.ts). A
   * stale run may be adopted. Null on runner runs and released runs.
   */
  ownerId: text("owner_id"),
  ownerHeartbeatAt: timestamp("owner_heartbeat_at", { withTimezone: true }),
  cliSessionId: text("cli_session_id"),
  /**
   * Whether the agent was exec'd as a live session or one-shot. A reattach
   * reads this instead of deciding again. Null on older runs (see
   * `liveSinceRecord`).
   */
  liveSession: boolean("live_session"),
  /** Whether this run's agent knew a thread's project commands, so the next run of its session is not told them again. */
  threadTools: boolean("thread_tools").notNull().default(false),
  threadToolsVersion: integer("thread_tools_version").notNull().default(0),
  sandboxExecution: jsonb("sandbox_execution").$type<{
    provider: "docker" | "local-process";
    id: string;
    sandboxId: string;
    generation: number;
  }>(),
  exitCode: integer("exit_code"),
  costUsd: numeric("cost_usd"),
  /**
   * How well the cost is known: measured (printed), estimated (tokens priced
   * from the catalog), assumed (nothing printed), notional (paid by a
   * subscription, see shouldShareAgentAuth). Null is "nobody has said", not
   * free.
   */
  costTier: text("cost_tier", { enum: ["measured", "estimated", "assumed", "notional"] }),
  /** What the tool printed, when it prints tokens rather than dollars. */
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  /** Dollars per million tokens the estimate used. Catalog prices change later. */
  pricePerMtok: jsonb("price_per_mtok").$type<{ input: number; output: number }>(),
  /**
   * For sharedAgentAuth below: whether the run borrowed the operator's agent
   * login, recorded at agent start. Local mode only.
   */
  /** Pins a personal connection at queue time. Kept after disconnect for ownership. */
  personalAccountId: uuid("personal_account_id"),
  personalCredentialIds: jsonb("personal_credential_ids").$type<Record<string, string | null>>().notNull().default({}),
  sharedAgentAuth: boolean("shared_agent_auth").notNull().default(false),
  numTurns: integer("num_turns"),
  error: text("error"),
  queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
  /** When a worker claimed the run, before the sandbox exists. Billing starts here. */
  startedAt: timestamp("started_at", { withTimezone: true }),
  /**
   * When the agent process started in the sandbox. The swarm board's
   * "working" and the long-run clock read this, not `startedAt`.
   */
  agentStartedAt: timestamp("agent_started_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  /** False only when Bento or the sandbox failed the run. */
  billable: boolean("billable").notNull().default(true),
  },
  (t) => [
    /** One agent per swarm task at a time. Backstops startRunIfIdle's check. */
    uniqueIndex("agent_runs_one_active_per_swarm_task_idx")
      .on(t.swarmTaskId)
      .where(sql`${t.swarmTaskId} is not null and ${t.status} in ('queued', 'starting', 'running')`),
    // Every conversation, resume, and session query reads a card's runs
    // newest first.
    index("agent_runs_feature_queued_idx").on(t.featureId, t.queuedAt),
    // The same for a swarm's runs.
    index("agent_runs_swarm_queued_idx").on(t.swarmId, t.queuedAt),
    index("agent_runs_swarm_task_queued_idx").on(t.swarmTaskId, t.queuedAt),
    // Partial: runs in flight, for the orphan sweep, stalled reaper and boot
    // recovery.
    index("agent_runs_active_idx")
      .on(t.executor, t.status)
      .where(sql`${t.status} in ('queued', 'starting', 'running')`),
    /** Pipeline run: a card at a stage. Swarm run: a swarm, maybe a task, no card. */
    check(
      "agent_runs_pipeline_shape",
      sql`${t.type} <> 'pipeline' or (${t.featureId} is not null and ${t.stageId} is not null
        and ${t.swarmId} is null and ${t.swarmTaskId} is null)`,
    ),
    check(
      "agent_runs_swarm_shape",
      sql`${t.type} <> 'swarm' or (${t.swarmId} is not null and ${t.featureId} is null and ${t.stageId} is null)`,
    ),
    /** Roles belong to one board, except judge. A swarm run can never be a "stage". */
    check(
      "agent_runs_role_for_type",
      sql`(${t.type} = 'pipeline' and ${t.role} in ('stage', 'judge', 'rebase'))
        or (${t.type} = 'swarm' and ${t.role} in ('planner', 'subplanner', 'worker', 'resolver', 'judge'))`,
    ),
  ],
);

export const runEvents = pgTable(
  "run_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
  },
  (t) => [uniqueIndex("run_events_run_seq_idx").on(t.runId, t.seq)],
);

/**
 * A message to a card's agent: queued, sent (handed to a run), delivered (a
 * result event confirmed it). A run ending with sent messages requeues them.
 */
export const featureMessages = pgTable(
  "feature_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    featureId: uuid("feature_id")
      .notNull()
      .references(() => features.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    /** Author. A run this starts uses only the author's own MCP connections. */
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    /** "thread": Bento's report of a thread to its coordinator, not a person's words. */
    source: text("source", { enum: ["person", "thread"] }).notNull().default("person"),
    sourceFeatureId: uuid("source_feature_id").references(() => features.id, { onDelete: "set null" }),
    status: text("status", { enum: ["queued", "sent", "delivered"] })
      .notNull()
      .default("queued"),
    /** The run that consumed this message; null while it waits. */
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [index("feature_messages_claim_idx").on(t.featureId, t.status, t.createdAt)],
);

/**
 * A question an agent is blocked on. The holder writes the row, the answer
 * route fills `answers` and nudges it. `requestId` and `input` let a
 * reattached process answer.
 */
export const runQuestions = pgTable(
  "run_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    /** Derived from the run on insert, for row-level security. Null in local mode. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** The agent's own id for the request, which its answer must echo. */
    requestId: text("request_id").notNull(),
    questions: jsonb("questions").notNull().$type<
      { question: string; header?: string; multiSelect: boolean; options: { label: string; description?: string }[] }[]
    >(),
    /** The tool input exactly as the agent sent it; the answer carries it back. */
    input: jsonb("input").notNull(),
    /** answered: not yet written to the agent. withdrawn: it stopped waiting. */
    status: text("status", { enum: ["pending", "answered", "delivered", "withdrawn"] })
      .notNull()
      .default("pending"),
    /** Question text to the answer the agent reads, as AskUserQuestion takes them. */
    answers: jsonb("answers").$type<Record<string, string>>(),
    answeredBy: text("answered_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("run_questions_run_request_idx").on(t.runId, t.requestId), index("run_questions_status_idx").on(t.runId, t.status)],
);

/** A skill an agent suggested in a conversation, waiting for the person to save or dismiss it. */
export const skillProposals = pgTable(
  "skill_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    featureId: uuid("feature_id")
      .notNull()
      .references(() => features.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    instructions: text("instructions").notNull(),
    /** The version of the skill this would replace. Null for a new skill. */
    baseVersion: text("base_version"),
    status: text("status", { enum: ["pending", "saved", "dismissed"] }).notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("skill_proposals_pending_idx").on(t.featureId, t.name).where(sql`${t.status} = 'pending'`)],
);

/**
 * Files an agent produced for people, captured when its run ends. Per run, so
 * earlier stages stay readable. Exactly one of `content` (text) and
 * `storageKey` (bytes in the artifact store) is set.
 */
export const runArtifacts = pgTable(
  "run_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    /**
     * Which board, stated outright as on agent_runs.type. The checks below
     * enforce it.
     */
    type: text("type", { enum: ["pipeline", "swarm"] }).notNull(),
    /** Null on a swarm's artifact. */
    featureId: uuid("feature_id").references(() => features.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    swarmId: uuid("swarm_id").references((): AnyPgColumn => swarms.id, { onDelete: "cascade" }),
    swarmTaskId: uuid("swarm_task_id").references((): AnyPgColumn => swarmTasks.id, { onDelete: "cascade" }),
    /** Held by value, so renaming or deleting the stage cannot orphan the artifact. */
    stageSlug: text("stage_slug").notNull(),
    stageName: text("stage_name").notNull(),
    // For a swarm artifact stageSlug and stageName hold the task's slug and
    // title. Do not invent a placeholder stage.
    /** Where the agent wrote it, relative to the workspace. Display only. */
    path: text("path").notNull(),
    kind: text("kind", { enum: ["markdown", "mermaid", "image", "html", "theme", "file"] }).notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    content: text("content"),
    storageKey: text("storage_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("run_artifacts_feature_idx").on(t.featureId, t.createdAt),
    index("run_artifacts_run_idx").on(t.runId),
    index("run_artifacts_swarm_idx").on(t.swarmId, t.createdAt),
    check("run_artifacts_content_or_key", sql`(${t.content} is null) <> (${t.storageKey} is null)`),
    /** Two checks, not an XOR: the owner must be the one the type claims. */
    check(
      "run_artifacts_pipeline_shape",
      sql`${t.type} <> 'pipeline' or (${t.featureId} is not null and ${t.swarmId} is null and ${t.swarmTaskId} is null)`,
    ),
    check(
      "run_artifacts_swarm_shape",
      sql`${t.type} <> 'swarm' or (${t.swarmId} is not null and ${t.featureId} is null)`,
    ),
  ],
);

/**
 * Agents hold no GitHub credential, so they record pull request text here and
 * the server applies it, at once or at the next publish (`appliedAt` marks
 * done). One row per repository and branch. A comment posts once, keyed by
 * its id in a hidden marker.
 */
export const pullRequestUpdates = pgTable(
  "pull_request_updates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    featureId: uuid("feature_id")
      .notNull()
      .references(() => features.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** By name, so the row survives the repository leaving the project. */
    repository: text("repository").notNull(),
    /** The card's branch when the row was written; see feature_pull_requests.branch. */
    branch: text("branch").notNull(),
    kind: text("kind", { enum: ["description", "comment"] }).notNull(),
    /** A new pull request title. Description rows only; null keeps the current one. */
    title: text("title"),
    /** The description or the comment. Empty means keep the current description. */
    body: text("body").notNull().default(""),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("pull_request_updates_feature_idx").on(t.featureId, t.branch, t.appliedAt),
    index("pull_request_updates_run_idx").on(t.runId),
  ],
);

export const gateChecks = pgTable("gate_checks", {
  id: uuid("id").primaryKey().defaultRandom(),
  featureId: uuid("feature_id")
    .notNull()
    .references(() => features.id, { onDelete: "cascade" }),
  /** For row-level security. Null in local mode. Set on insert, never changed. */
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  stageId: uuid("stage_id")
    .notNull()
    .references(() => stages.id),
  criterion: jsonb("criterion").notNull(),
  status: text("status", { enum: ["pending", "passed", "failed"] }).notNull().default("pending"),
  detail: jsonb("detail"),
  lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true }),
  ...timestamps,
});

/** Personal API credentials, isolated by authenticated user RLS. */
export const userSecrets = pgTable("user_secrets", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  ciphertext: text("ciphertext").notNull(),
  hint: text("hint").notNull().default(""),
  ...timestamps,
}, (t) => [uniqueIndex("user_secrets_user_name_idx").on(t.userId, t.name)]);

/** Agent credentials, encrypted at rest. Organization scoped, null in local mode. */
export const secrets = pgTable(
  "secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    /** Masked tail, so the UI can show which key is stored. */
    hint: text("hint").notNull().default(""),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("secrets_org_name_idx").on(t.organizationId, t.name),
    uniqueIndex("secrets_local_name_idx").on(t.name).where(sql`${t.organizationId} is null`),
  ],
);

/** Organization-owned model endpoints. Keys are encrypted and never returned by the API. */
export const customModelProviders = pgTable(
  "custom_model_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull().references(() => user.id),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    protocol: text("protocol", { enum: CUSTOM_PROVIDER_PROTOCOLS }).notNull(),
    baseUrl: text("base_url").notNull(),
    models: jsonb("models").$type<{ id: string; name: string }[]>().notNull(),
    encryptedApiKey: text("encrypted_api_key"),
    keyHint: text("key_hint"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("custom_model_providers_org_slug_idx").on(t.organizationId, t.slug),
    uniqueIndex("custom_model_providers_local_slug_idx").on(t.slug).where(sql`${t.organizationId} is null`),
  ],
);

/**
 * One Linear connection per organization, by an encrypted personal API key. A
 * partial unique index keeps local mode to one.
 */
export const linearConnections = pgTable(
  "linear_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    encryptedApiKey: text("encrypted_api_key").notNull(),
    /** Masked tail, so the UI can show which key is stored. */
    hint: text("hint").notNull().default(""),
    /** Linear's id for the webhook we provisioned, when we could. */
    webhookId: text("webhook_id"),
    encryptedWebhookSecret: text("encrypted_webhook_secret"),
    /** Target project for "bento" label imports from unmapped teams. */
    defaultProjectId: uuid("default_project_id").references(() => projects.id, { onDelete: "set null" }),
    // Issue filing settings live on the projects table.
    ...timestamps,
  },
  (t) => [
    uniqueIndex("linear_connections_org_idx").on(t.organizationId),
    uniqueIndex("linear_connections_local_idx").on(sql`(organization_id is null)`).where(sql`${t.organizationId} is null`),
  ],
);

export const linearTeamMappings = pgTable(
  "linear_team_mappings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    linearTeamId: text("linear_team_id").notNull(),
    linearTeamKey: text("linear_team_key").notNull(),
    linearTeamName: text("linear_team_name").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("linear_team_mappings_org_team_idx").on(t.organizationId, t.linearTeamId),
    uniqueIndex("linear_team_mappings_local_team_idx").on(t.linearTeamId).where(sql`${t.organizationId} is null`),
  ],
);

/**
 * Links a Linear issue to its feature. The unique index stops webhook, sweep
 * and manual import from duplicating it.
 */
export const linearIssueLinks = pgTable(
  "linear_issue_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    featureId: uuid("feature_id")
      .notNull()
      .unique()
      .references(() => features.id, { onDelete: "cascade" }),
    linearIssueId: text("linear_issue_id").notNull(),
    linearIssueIdentifier: text("linear_issue_identifier").notNull(),
    linearIssueUrl: text("linear_issue_url").notNull(),
    linearTeamId: text("linear_team_id").notNull(),
    /** The last Linear state Bento pushed, to drop the webhook echoing it back. */
    lastOutboundStateType: text("last_outbound_state_type"),
    lastInboundUpdatedAt: timestamp("last_inbound_updated_at", { withTimezone: true }),
    /** Set when Linear deletes the issue; the feature stays. */
    stale: boolean("stale").notNull().default(false),
    /**
     * Set while filing. The link is reserved with the issue id before calling
     * Linear, so a retry recovers the issue and the webhook cannot import it
     * as a second card.
     */
    pending: boolean("pending").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("linear_issue_links_org_issue_idx").on(t.organizationId, t.linearIssueId),
    uniqueIndex("linear_issue_links_local_issue_idx").on(t.linearIssueId).where(sql`${t.organizationId} is null`),
  ],
);

/**
 * One Slack connection per organization, bot token encrypted. A partial
 * unique index keeps local mode to one.
 */
export const slackConnections = pgTable(
  "slack_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackTeamName: text("slack_team_name").notNull(),
    botUserId: text("bot_user_id").notNull(),
    encryptedBotToken: text("encrypted_bot_token").notNull(),
    installedBy: text("installed_by")
      .notNull()
      .references(() => user.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("slack_connections_org_idx").on(t.organizationId),
    uniqueIndex("slack_connections_local_idx").on(sql`(organization_id is null)`).where(sql`${t.organizationId} is null`),
    uniqueIndex("slack_connections_team_idx").on(t.slackTeamId),
  ],
);

/**
 * Per-member Slack preferences. slackUserId is filled on the first email
 * match, so later lookups do not need the email.
 */
export const slackUserSettings = pgTable(
  "slack_user_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slackUserId: text("slack_user_id"),
    defaultProjectId: uuid("default_project_id").references(() => projects.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("slack_user_settings_org_user_idx").on(t.organizationId, t.userId),
    uniqueIndex("slack_user_settings_local_user_idx").on(t.userId).where(sql`${t.organizationId} is null`),
    uniqueIndex("slack_user_settings_org_slack_user_idx")
      .on(t.organizationId, t.slackUserId)
      .where(sql`${t.slackUserId} is not null`),
    uniqueIndex("slack_user_settings_local_slack_user_idx")
      .on(t.slackUserId)
      .where(sql`${t.organizationId} is null AND ${t.slackUserId} is not null`),
  ],
);

/** Links a Slack-created card to its thread. Notify jobs no-op without it. */
export const slackThreadLinks = pgTable(
  "slack_thread_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Exactly one board owns the thread. */
    featureId: uuid("feature_id").references(() => features.id, { onDelete: "cascade" }),
    swarmId: uuid("swarm_id").references((): AnyPgColumn => swarms.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackThreadTs: text("slack_thread_ts").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    /** ts of the needs-review message, so a later decision can update it. */
    reviewMessageTs: text("review_message_ts"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("slack_thread_links_org_feature_idx")
      .on(t.organizationId, t.featureId)
      .where(sql`${t.featureId} is not null`),
    uniqueIndex("slack_thread_links_local_feature_idx")
      .on(t.featureId)
      .where(sql`${t.organizationId} is null AND ${t.featureId} is not null`),
    uniqueIndex("slack_thread_links_org_swarm_idx")
      .on(t.organizationId, t.swarmId)
      .where(sql`${t.swarmId} is not null`),
    uniqueIndex("slack_thread_links_local_swarm_idx")
      .on(t.swarmId)
      .where(sql`${t.organizationId} is null AND ${t.swarmId} is not null`),
    uniqueIndex("slack_thread_links_thread_idx").on(t.slackTeamId, t.slackChannelId, t.slackThreadTs),
    check("slack_thread_links_owner_shape", sql`(${t.featureId} is null) <> (${t.swarmId} is null)`),
  ],
);

/** An @bento mention awaiting a project picker. Expires, so no late card. */
export const slackPendingMentions = pgTable(
  "slack_pending_mentions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackThreadTs: text("slack_thread_ts").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("slack_pending_mentions_expires_idx").on(t.expiresAt),
    uniqueIndex("slack_pending_mentions_thread_idx").on(t.slackTeamId, t.slackChannelId, t.slackThreadTs),
  ],
);

/**
 * Remote MCP servers an organization defines. Agents never see the URL: runs
 * get a gateway URL and a run token, and the gateway attaches the credential.
 */
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The creator. Kept for attribution; access is decided by the org. */
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /**
     * Null is a team server. Set, it is one member's: only their runs get it,
     * with only their credential.
     */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Stable key the harness configs use; [a-z0-9-]. */
    slug: text("slug").notNull(),
    url: text("url").notNull(),
    transport: text("transport", { enum: ["http", "sse"] }).notNull().default("http"),
    authType: text("auth_type", { enum: ["none", "api_key", "oauth"] }).notNull(),
    /**
     * The organization's shared credential or each member's own. OAuth only:
     * API keys are always organization wide.
     */
    credentialScope: text("credential_scope", { enum: ["org", "user"] }).notNull().default("org"),
    enabled: boolean("enabled").notNull().default(true),
    /**
     * "Authorization" sends "Bearer <key>", any other name the raw key. A
     * write-time denylist stops it shadowing proxied headers.
     */
    apiKeyHeader: text("api_key_header").notNull().default("Authorization"),
    // OAuth client and discovery cache. Cleared when the URL origin, auth
    // type, or credential scope changes: credentials must never outlive the
    // endpoints they were minted against.
    clientId: text("client_id"),
    encryptedClientSecret: text("encrypted_client_secret"),
    clientRegistration: text("client_registration", { enum: ["manual", "dynamic"] }),
    authorizationEndpoint: text("authorization_endpoint"),
    tokenEndpoint: text("token_endpoint"),
    registrationEndpoint: text("registration_endpoint"),
    issuer: text("issuer"),
    /** RFC 9207: when true, the callback refuses a response without the issuer. */
    issParamSupported: boolean("iss_param_supported").notNull().default(false),
    /** RFC 8707 resource indicator; defaults to the server URL. */
    resource: text("resource"),
    scopes: text("scopes"),
    metadataDiscoveredAt: timestamp("metadata_discovered_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // Unique among team servers, and per member among personal ones. A team
    // slug wins a collision.
    uniqueIndex("mcp_servers_org_slug_idx").on(t.organizationId, t.slug).where(sql`${t.userId} is null`),
    uniqueIndex("mcp_servers_local_slug_idx")
      .on(t.slug)
      .where(sql`${t.organizationId} is null and ${t.userId} is null`),
    uniqueIndex("mcp_servers_org_user_slug_idx")
      .on(t.organizationId, t.userId, t.slug)
      .where(sql`${t.userId} is not null`),
    uniqueIndex("mcp_servers_local_user_slug_idx")
      .on(t.userId, t.slug)
      .where(sql`${t.organizationId} is null and ${t.userId} is not null`),
  ],
);

/**
 * A credential for one MCP server, encrypted. Null userId is the
 * organization's, else one member's. The gateway never falls back between
 * them.
 */
export const mcpCredentials = pgTable(
  "mcp_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    serverId: uuid("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    /** Filled by the inherit trigger from the parent server row. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["api_key", "oauth"] }).notNull(),
    /** SecretBox ciphertext: the API key, or the OAuth access token. */
    encryptedSecret: text("encrypted_secret").notNull(),
    encryptedRefreshToken: text("encrypted_refresh_token"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** OAuth scopes actually granted. */
    scope: text("scope"),
    /** The token endpoint origin this was minted against. Refresh refuses a mismatch. */
    tokenEndpointOrigin: text("token_endpoint_origin"),
    /** Masked tail for API keys, so the UI can show which key is stored. */
    hint: text("hint").notNull().default(""),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("mcp_credentials_server_user_idx").on(t.serverId, t.userId),
    uniqueIndex("mcp_credentials_server_org_idx").on(t.serverId).where(sql`${t.userId} is null`),
  ],
);

/**
 * The run token a sandbox holds instead of a real credential, stored as
 * sha256 only. Only orchestrator code on the owner pool writes it: bento_user
 * gets no DML.
 */
export const mcpRunGrants = pgTable(
  "mcp_run_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    /** Filled by the inherit trigger from the parent run row. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Copied at mint so stopping a swarm revokes its grants. Null on pipeline runs. */
    swarmId: uuid("swarm_id").references((): AnyPgColumn => swarms.id, { onDelete: "cascade" }),
    /** From agent_runs.started_by. Null means auto-started: no per-user servers. */
    actingUserId: text("acting_user_id").references(() => user.id, { onDelete: "set null" }),
    tokenHash: text("token_hash").notNull(),
    /** Servers pinned at mint; the gateway refuses ids outside this set. */
    serverIds: jsonb("server_ids").$type<string[]>().notNull().default([]),
    /** Stored secrets the model proxy may use for this run. Empty if none proxied. */
    modelCredentials: text("model_credentials").array().notNull().default(sql`'{}'::text[]`),
    /**
     * When the model proxy itself failed (never the provider). Cleared by the
     * provider's next answer. A run failing while set is not billed.
     */
    proxyFailedAt: timestamp("proxy_failed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    requestCount: integer("request_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mcp_run_grants_run_idx").on(t.runId),
    uniqueIndex("mcp_run_grants_token_idx").on(t.tokenHash),
    index("mcp_run_grants_expires_idx").on(t.expiresAt),
  ],
);

/**
 * A token an outside agent presents to Bento's MCP server (/api/mcp-server).
 * Acts as its creator within its scope. Stored as sha256. No expiry: valid
 * until disconnected or its owner leaves.
 */
export const mcpConnections = pgTable(
  "mcp_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The member this connection acts as. Their departure ends it. */
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** "projects" reaches only projectIds, re-checked live on every request. */
    scope: text("scope", { enum: ["organization", "projects"] }).notNull(),
    projectIds: jsonb("project_ids").$type<string[]>().notNull().default([]),
    tokenHash: text("token_hash").notNull(),
    /** Masked tail so the UI can say which token a row is. */
    tokenHint: text("token_hint").notNull().default(""),
    /** OAuth refresh token hash. Read only by the token endpoint, never a Bearer. */
    refreshTokenHash: text("refresh_token_hash"),
    /** The OAuth client_id that created this connection, when it did. */
    oauthClientId: text("oauth_client_id"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    requestCount: integer("request_count").notNull().default(0),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("mcp_connections_token_idx").on(t.tokenHash),
    uniqueIndex("mcp_connections_refresh_idx").on(t.refreshTokenHash),
    index("mcp_connections_org_idx").on(t.organizationId),
  ],
);

/** RFC 7591 OAuth clients. Not tenant-scoped: they register before sign-in. */
export const mcpOAuthClients = pgTable(
  "mcp_oauth_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id").notNull(),
    clientSecretHash: text("client_secret_hash"),
    clientName: text("client_name").notNull().default(""),
    redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
    ...timestamps,
  },
  (t) => [uniqueIndex("mcp_oauth_clients_client_idx").on(t.clientId)],
);

/** An authorization request awaiting consent. Short-lived, not tenant-scoped. */
export const mcpOAuthRequests = pgTable(
  "mcp_oauth_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    state: text("state"),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    scope: text("scope"),
    /** Claimed on the first consent read, so another account cannot finish it. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("mcp_oauth_requests_expires_idx").on(t.expiresAt)],
);

/** Single-use codes. Child of the connection, so a disconnect deletes them. */
export const mcpOAuthCodes = pgTable(
  "mcp_oauth_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull(),
    clientId: text("client_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => mcpConnections.id, { onDelete: "cascade" }),
    /** Filled by the inherit trigger from the parent connection row. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** SecretBox ciphertext of both tokens. Deleted once the code is exchanged. */
    tokenBundle: text("token_bundle").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mcp_oauth_codes_hash_idx").on(t.codeHash),
    index("mcp_oauth_codes_expires_idx").on(t.expiresAt),
  ],
);

/** One GitHub App installation selected by each hosted organization. */
export const githubInstallations = pgTable("github_installations", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: text("organization_id")
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: "cascade" }),
  installationId: text("installation_id").notNull().unique(),
  accountLogin: text("account_login").notNull(),
  accountType: text("account_type").notNull(),
  installedBy: text("installed_by")
    .notNull()
    .references(() => user.id),
  ...timestamps,
});

/**
 * A swarm: one goal, split by a planner into a task tree, worked in parallel,
 * landed on one branch by a server-owned merge queue. Shares agent_runs with
 * cards.
 */

/** One swarm. Spend is split by how well it is known. */
export const swarms = pgTable(
  "swarms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Stable handle inside the project, used in branch names and URLs. */
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    goal: text("goal").notNull().default(""),
    plannerProfileId: uuid("planner_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    workerProfileId: uuid("worker_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    /**
     * "worktree": agents share the project's checkout on the server, which a
     * clone driver refuses. "sandbox": the driver decides. Fixed at creation.
     * No default, on purpose.
     */
    workerIsolation: text("worker_isolation", { enum: ["sandbox", "worktree"] }).notNull(),
    /** Extra instructions for planner and workers. Read fresh on every run. */
    plannerInstructions: text("planner_instructions"),
    workerInstructions: text("worker_instructions"),
    /** Reads a finished swarm before it is called done. Null: no judge. */
    judgeProfileId: uuid("judge_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    /** Must pass before the swarm is done, run once in the swarm's checkout. */
    completionCommand: text("completion_command"),
    /** 1: the planner writes the whole tree. More lets sub planners take a node. */
    maxPlanDepth: integer("max_plan_depth").notNull().default(1),
    status: text("status", {
      enum: [
        "draft",
        "planning",
        "running",
        "paused",
        "blocked",
        "done",
        "failed",
        "cancelled",
        /**
         * Endings, not pauses. Both keep what landed and can be reopened with
         * a raise.
         */
        "budget_exhausted",
        "timed_out",
      ],
    })
      .notNull()
      .default("draft"),
    /** Why it is paused, which decides the board's sentence and how to resume. */
    pausedReason: text("paused_reason", {
      enum: ["manual", "budget", "time_limit", "attention", "plan_limit", "error", "usage_limit"],
    }),
    /** A usage limit's reset. Kept after it lifts: earlier limit failures are done. */
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    /** The status a usage limit pause interrupted, which lifting it restores. */
    pausedFrom: text("paused_from", { enum: ["planning", "running", "blocked"] }),
    /** The single branch every task lands onto. */
    branchName: text("branch_name"),
    /** When its local checkout was removed so the branch can be opened elsewhere. */
    branchReleasedAt: timestamp("branch_released_at", { withTimezone: true }),
    /** The swarm's own machine: the planner runs and the merge queue lands here. */
    sandboxId: uuid("sandbox_id").references(() => sandboxes.id, { onDelete: "set null" }),
    /** Ceilings, set at creation and changeable after. Null means none. */
    budgetUsd: numeric("budget_usd"),
    maxWorkers: integer("max_workers").notNull().default(4),
    timeLimitMin: integer("time_limit_min"),
    /**
     * A document swarm's leaves write sections of docs/<slug>.md, and setup
     * and test commands are skipped.
     */
    deliverable: text("deliverable", { enum: ["code", "document"] })
      .notNull()
      .default("code"),
    /** An existing branch to continue on. Null: cut from the default branch. */
    startBranch: text("start_branch"),
    /** "existing": the person supplied a plan, and the planner turns it into the tree. */
    planMode: text("plan_mode", { enum: ["goal", "existing"] }).notNull().default("goal"),
    /** Reopen count. It names the follow up nodes. */
    reopenCount: integer("reopen_count").notNull().default(0),
    /** Spend so far, by how well it is known. See the table comment. */
    spentMeasuredUsd: numeric("spent_measured_usd").notNull().default("0"),
    spentEstimatedUsd: numeric("spent_estimated_usd").notNull().default("0"),
    spentAssumedUsd: numeric("spent_assumed_usd").notNull().default("0"),
    /** Runs on a subscription. Shown, but never counted against the budget. */
    spentNotionalUsd: numeric("spent_notional_usd").notNull().default("0"),
    /** So the planner is warned once. Cleared when the budget is raised. */
    budgetWarnedAt: timestamp("budget_warned_at", { withTimezone: true }),
    /** Nulled, not cascaded: the swarm outlives the account that started it. */
    startedBy: text("started_by").references(() => user.id, { onDelete: "set null" }),
    /**
     * The commit Bento last pushed per repository url: the lease for the next
     * push, which refuses if anything else is there.
     */
    pushedHeads: jsonb("pushed_heads").$type<Record<string, string>>().notNull().default({}),
    /** When Bento last pushed the swarm's branch, to tell a copy on GitHub that is behind a later landing. */
    branchPushedAt: timestamp("branch_pushed_at", { withTimezone: true }),
    /** A publish in progress, claimed so a second click waits for it rather than racing its push. */
    publishingSince: timestamp("publishing_since", { withTimezone: true }),
    /** The planner's summary of the change, written as it plans, and the pull request's description. */
    pullRequestDescription: text("pull_request_description"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Drives "pick up where you left off" without touching updatedAt. */
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("swarms_project_slug_idx").on(t.projectId, t.slug),
    index("swarms_project_idx").on(t.projectId),
  ],
);

/** One plan node. parentId is null at the top, position orders siblings. */
export const swarmTasks = pgTable(
  "swarm_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    swarmId: uuid("swarm_id")
      .notNull()
      .references(() => swarms.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Null at the top of the tree. Deleting a node takes its subtree. */
    parentId: uuid("parent_id").references((): AnyPgColumn => swarmTasks.id, { onDelete: "cascade" }),
    /** Containment rolls status up. A dependency only waits for the parent's work. */
    parentRelation: text("parent_relation", { enum: ["contains", "depends_on"] }).notNull().default("contains"),
    position: integer("position").notNull().default(0),
    /** A plan node is split further, never worked. A leaf is an agent's work. */
    nodeType: text("node_type", { enum: ["plan", "leaf"] }).notNull().default("leaf"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    /** open is not yet handed out, assigned is ready for an agent, landed is merged. */
    status: text("status", {
      enum: ["open", "assigned", "working", "landed", "done", "blocked", "failed", "cancelled"],
    })
      .notNull()
      .default("open"),
    /**
     * Why this task wants a person, independent of status. long_running and
     * escalated are set by the clock, the rest by events. "blocked" is left
     * to status.
     */
    attention: text("attention", {
      enum: ["long_running", "escalated", "question", "failed", "conflict", "budget", "plan_limit"],
    }),
    /** Rough size from the planner. Orders work and spreads budget, never bills. */
    weight: integer("weight").notNull().default(1),
    /** The branch this leaf's work is on, before it lands. */
    branchName: text("branch_name"),
    /** Nulled, not cascaded: the task outlives the attempt. */
    assignedRunId: uuid("assigned_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    /** Coordinator bookkeeping read only with the row: retry counts, notes. */
    flags: jsonb("flags").$type<Record<string, unknown>>().notNull().default({}),
    report: text("report"),
    /** A reopen's instruction, on the node it created. Null on first-pass nodes. */
    followUpInstruction: text("follow_up_instruction"),
    /** Spend attributed to this task, counted the ways a swarm's is. */
    costMeasuredUsd: numeric("cost_measured_usd").notNull().default("0"),
    costEstimatedUsd: numeric("cost_estimated_usd").notNull().default("0"),
    costAssumedUsd: numeric("cost_assumed_usd").notNull().default("0"),
    /** The tier the cap does not count. See swarms.spent_notional_usd. */
    costNotionalUsd: numeric("cost_notional_usd").notNull().default("0"),
    /** A person's choice of agent for this leaf. Null: the swarm's worker. */
    agentProfileId: uuid("agent_profile_id").references(() => agentProfiles.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    ...timestamps,
  },
  // The plan is drawn as "children of this node, in order".
  (t) => [index("swarm_tasks_tree_idx").on(t.swarmId, t.parentId, t.position)],
);

/** Append-only history of one task. */
export const swarmTaskEvents = pgTable(
  "swarm_task_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => swarmTasks.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "created",
        "status_changed",
        "assigned",
        "attention_raised",
        "attention_cleared",
        "reported",
        // A planner was handed this leaf's report or failure, and that
        // planner ended before deciding. Text enum, so no migration.
        "review_requested",
        "review_interrupted",
        "landed",
        "note",
      ],
    }).notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    actorUserId: text("actor_user_id").references(() => user.id),
    detail: jsonb("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("swarm_task_events_task_at_idx").on(t.taskId, t.at)],
);

/**
 * The merge queue. A partial unique index allows one landing row per swarm,
 * so coordinators, retries and restarts cannot land two branches at once.
 */
export const swarmLandings = pgTable(
  "swarm_landings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    swarmId: uuid("swarm_id")
      .notNull()
      .references(() => swarms.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => swarmTasks.id, { onDelete: "cascade" }),
    /** Denormalized so a landing still names its branch after a replan. */
    branchName: text("branch_name"),
    /** Queue order, lowest first. */
    position: integer("position").notNull().default(0),
    status: text("status", {
      enum: ["queued", "landing", "landed", "conflicted", "failed", "cancelled"],
    })
      .notNull()
      .default("queued"),
    /** The resolver for this landing's conflict. Nulled, not cascaded. */
    resolverRunId: uuid("resolver_run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    attempt: integer("attempt").notNull().default(0),
    error: text("error"),
    /** A stable word for the console and analytics. `error` is for people. */
    errorCode: text("error_code"),
    /** A backoff: not promoted before this. Null means no wait. */
    notBefore: timestamp("not_before", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("swarm_landings_queue_idx").on(t.swarmId, t.position),
    uniqueIndex("swarm_landings_one_in_flight_idx")
      .on(t.swarmId)
      .where(sql`${t.status} = 'landing'`),
  ],
);

/** The swarm branch's pull request in each repository it changed. */
export const swarmPullRequests = pgTable(
  "swarm_pull_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    swarmId: uuid("swarm_id")
      .notNull()
      .references(() => swarms.id, { onDelete: "cascade" }),
    /** Kept when the repository leaves, so an open pull request keeps its record. */
    repositoryId: uuid("repository_id").references(() => repositories.id, { onDelete: "set null" }),
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Denormalized so a row still names its repository after a removal. */
    repoUrl: text("repo_url").notNull(),
    number: integer("number").notNull(),
    url: text("url").notNull(),
    /** The lease for the next force push. See feature_pull_requests.head_sha. */
    headSha: text("head_sha"),
    ...timestamps,
  },
  (t) => [uniqueIndex("swarm_pull_requests_swarm_repo_idx").on(t.swarmId, t.repoUrl)],
);

/** Like a card message: queued, sent, delivered. Null taskId is the planner. */
export const swarmMessages = pgTable(
  "swarm_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    swarmId: uuid("swarm_id")
      .notNull()
      .references(() => swarms.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => swarmTasks.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    /**
     * A person, or Bento itself. System notices are labelled apart so the
     * planner never takes them as a person's request.
     */
    source: text("source", { enum: ["person", "system"] }).notNull().default("person"),
    /** Author. A run this starts uses only the author's own MCP connections. */
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    status: text("status", { enum: ["queued", "sent", "delivered"] })
      .notNull()
      .default("queued"),
    /** The run that consumed this message; null while it waits. */
    runId: uuid("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [index("swarm_messages_claim_idx").on(t.swarmId, t.taskId, t.status, t.createdAt)],
);

/**
 * One row per plan source given at creation. A person's input, quoted as
 * untrusted wherever a prompt carries it. Immutable: further work goes
 * through reopen.
 */
export const swarmPlanSources = pgTable(
  "swarm_plan_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    swarmId: uuid("swarm_id")
      .notNull()
      .references(() => swarms.id, { onDelete: "cascade" }),
    /** For row-level security. Null in local mode. Set on insert, never changed. */
    organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
    /** Position in the person's list, which is the order the planner hears them. */
    position: integer("position").notNull().default(0),
    kind: text("kind", { enum: ["file", "website"] }).notNull(),
    /** The file's name as uploaded (a relative path, for a folder), or the page's title or address. */
    name: text("name").notNull(),
    /** The address a website source was fetched from. Null on a file. */
    url: text("url"),
    /** The media type the source was read as: what a page answered with, or what the file's name says. */
    mime: text("mime").notNull(),
    /** Characters of text. Zero when there is none. */
    size: integer("size").notNull(),
    /** Text, or a PDF's extracted text. Null for an image or a scanned PDF. */
    content: text("content"),
    /**
     * An artifact store key for a PDF or image, never a URL. Access is
     * decided by this row, never by the key. Null for text.
     */
    storageKey: text("storage_key"),
    /** Bytes in the store. Null when nothing is stored. */
    byteSize: integer("byte_size"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("swarm_plan_sources_swarm_idx").on(t.swarmId, t.position),
    // A source with neither text nor bytes is nothing a planner could read.
    check("swarm_plan_sources_content_or_key", sql`${t.content} is not null or ${t.storageKey} is not null`),
  ],
);

/**
 * The last fetched model list. One row, not tenant data: bento_user can read
 * but not replace it. Absent, the committed snapshots serve.
 */
export const modelCatalogSnapshots = pgTable(
  "model_catalog_snapshots",
  {
    id: text("id").primaryKey().default("current"),
    generated: jsonb("generated").$type<CatalogProvider[]>().notNull(),
    gateway: jsonb("gateway").$type<CatalogProvider[]>().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("model_catalog_snapshots_singleton", sql`${t.id} = 'current'`)],
);

/** Durable receipts for provider actions. Never store prompts, keys or environment here. */
export const sandboxOperations = pgTable("sandbox_operations", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  workspaceKey: text("workspace_key").notNull(),
  provider: text("provider").notNull(),
  action: text("action", { enum: ["provision", "hibernate", "wake", "destroy"] }).notNull(),
  state: text("state", { enum: ["executing", "succeeded", "unknown"] }).notNull().default("executing"),
  handle: jsonb("handle").$type<{ externalId: string; provider: "docker" | "local-process"; workdir: string; imageRef?: string }>(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
  errorClass: text("error_class"),
  ...timestamps,
}, (t) => [index("sandbox_operations_unfinished_idx").on(t.heartbeatAt).where(sql`${t.state} <> 'succeeded'`)]);

export const sandboxUsageLeases = pgTable("sandbox_usage_leases", {
  id: uuid("id").primaryKey().defaultRandom(),
  sandboxId: uuid("sandbox_id").notNull().references(() => sandboxes.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  purpose: text("purpose").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (t) => [index("sandbox_usage_leases_sandbox_idx").on(t.sandboxId, t.expiresAt)]);

/** Personal subscription credentials. Never owned by an organization. */
export const agentAccounts = pgTable("agent_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ["anthropic", "openai-codex", "opencode"] }).notNull(),
  ciphertext: text("ciphertext").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  reconnectRequired: boolean("reconnect_required").notNull().default(false),
  ...timestamps,
}, (t) => [uniqueIndex("agent_accounts_user_provider_idx").on(t.userId, t.provider)]);

/** Login state is encrypted and scoped to the initiating user, across replicas. */
export const agentAccountLogins = pgTable("agent_account_logins", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  provider: text("provider", { enum: ["anthropic", "openai-codex", "opencode"] }).notNull(),
  id: uuid("id").primaryKey().defaultRandom(),
  ciphertext: text("ciphertext").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  nextPollAt: timestamp("next_poll_at", { withTimezone: true }).notNull(),
}, (t) => [uniqueIndex("agent_account_logins_user_provider_idx").on(t.userId, t.provider)]);
