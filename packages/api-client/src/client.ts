import type {
  AccountSession,
  Organization,
  OrganizationDetails,
  OrganizationInvitation,
  PlanState,
  TeamPolicy,
} from "./settings.js";
import { SseParser, type AgentCli, type AgentDelta, type AgentEvent, type RecordedRunEvent, type CatalogProvider, type CustomProviderProtocol, type GateCriteria, type TurnState } from "@bento/core";
import { BUILD_HEADER } from "@bento/core";
import type {
  AgentProfile,
  AgentRun,
  QuestionChoice,
  RunQuestion,
  AgentTool,
  AnalyticsQuery,
  CompletionRange,
  Feature,
  FeatureChanges,
  FeatureCheckStatus,
  FeatureMergeStatus,
  FeaturePullRequest,
  FeaturePullRequestRecord,
  FeaturePullRequestStatus,
  FeatureEvent,
  GateState,
  Pipeline,
  Project,
  ProjectAnalytics,
  ProjectArtifactCard,
  ProjectCompletions,
  ProjectSession,
  ProjectUsage,
  RelatedGroup,
  Repository,
  RunArtifact,
  Stage,
  SwarmDetailResponse,
  SwarmRow,
  SwarmSummaryRow,
  FlagSnapshot,
  AgentModels,
} from "./types.js";

/**
 * One finished run in a card's conversation: the tail of its events,
 * where that tail begins, and how many earlier lines the server kept
 * back for getEventsBefore.
 */
export interface ConversationBlock {
  runId: string;
  agentName: string;
  queuedAt: string;
  status: string;
  /**
   * This run is the next message of the conversation in the block
   * above it (a follow-up answered in the same session), so it is drawn
   * without a header of its own. Absent from older servers.
   */
  continues?: boolean;
  events: AgentEvent[];
  firstSeq: number | null;
  earlier: number;
}

export interface TokenStore {
  get(): string | null | Promise<string | null>;
  set(token: string | null): void | Promise<void>;
}

export interface ClientOptions {
  baseUrl: string;
  /** Bearer token source for non-browser clients (TUI, Mac app). */
  tokens?: TokenStore;
  fetch?: typeof fetch;
  /**
   * A response named a console build (`x-bento-build`) this client had
   * not seen. Fires once per distinct value. The console uses it to
   * offer a reload after a deploy; other clients leave it unset.
   */
  onBuild?: (build: string) => void;
}

export interface CustomModelProviderInput {
  slug: string;
  name: string;
  protocol: CustomProviderProtocol;
  baseUrl: string;
  models: { id: string; name: string }[];
}

export interface CustomModelProvider extends CustomModelProviderInput {
  id: string;
  organizationId: string | null;
  keyHint: string | null;
  hasApiKey: boolean;
  hasPersonalApiKey?: boolean;
  personalKeyHint?: string | null;
}

export interface RunStreamHandlers {
  onEvent?: (event: RecordedRunEvent, seq: number) => void;
  onDelta?: (delta: AgentDelta) => void;
  /** A live run's agent started or ended a turn, as the server holding it says. */
  onTurn?: (state: TurnState) => void;
  onDone?: (status: string) => void;
  /**
   * The stream failed: a rejected token, a dropped connection, or a
   * handler that threw. Fired on the fetch transport only; the
   * EventSource transport reconnects on its own instead.
   */
  onError?: (error: Error) => void;
}

export interface GitHubConnection {
  configured: boolean;
  connected: boolean;
  /** True when something can actually push: an App installation, or a saved token. */
  canPublish: boolean;
  canManage: boolean;
  installation: { accountLogin: string; accountType: string } | null;
  /**
   * Whether this user has a GitHub identity attached to their Bento
   * account. Installing the App needs one, so an account made with an
   * email and a password has a step to do first.
   */
  identityLinked: boolean;
  /** Whether attaching one is possible here, which needs GitHub sign in configured. */
  canLinkIdentity: boolean;
}

/** An installation of the App the signed-in user could connect. */
export interface GitHubInstallationOption {
  installationId: string;
  accountLogin: string | null;
  accountType: string | null;
}

export interface LinearTeamMapping {
  id: string;
  linearTeamId: string;
  linearTeamKey: string;
  linearTeamName: string;
  projectId: string;
}

export interface LinearConnection {
  connected: boolean;
  /** Masked tail of the stored key, so the UI can show which one. */
  hint: string | null;
  /** True when Linear can push changes to us as they happen. */
  webhook: boolean;
  defaultProjectId: string | null;
  canManage: boolean;
  mappings: LinearTeamMapping[];
}

export interface SlackConnection {
  configured: boolean;
  connected: boolean;
  canManage: boolean;
  teamName: string | null;
  defaultProjectId: string | null;
  eventsUrl?: string | null;
  interactivityUrl?: string | null;
}

export interface McpCatalogEntry {
  /** Reverse-DNS registry name, stable across versions. */
  name: string;
  title: string;
  description: string;
  url: string;
  transport: "http" | "sse";
  /** Publishing namespace, so a wrapper does not read as the vendor. */
  publisher: string;
  /** Suggested tool name, derived from the registry name. */
  slug: string;
  /** Icon served from Bento's own origin, or null when the service has none. */
  iconUrl: string | null;
  /** On the curated list, so the console leads with it. */
  featured: boolean;
  /** Curated category, or null when this server is not mapped. */
  category: string | null;
  /** Already in this team's registry (or the caller's own servers). */
  added: boolean;
}

export interface McpCatalog {
  /** False when the registry could not be read; the list is then empty. */
  reachable: boolean;
  canManage: boolean;
  entries: McpCatalogEntry[];
}

export interface McpServerStatus {
  id: string;
  name: string;
  slug: string;
  url: string;
  transport: "http" | "sse";
  authType: "none" | "api_key" | "oauth";
  credentialScope: "org" | "user";
  /** A member's own server: only their runs get it. */
  personal: boolean;
  /** True when this personal server belongs to the caller. */
  mine: boolean;
  /** For a teammate's personal server an admin can see, who owns it. */
  ownerName: string | null;
  enabled: boolean;
  apiKeyHeader: string;
  oauthClientConfigured: boolean;
  /** Masked hint only; no route returns a stored secret. */
  orgCredential: { connected: boolean; hint: string; expiresAt: string | null } | null;
  /** The caller's own connection, for per-user and personal servers. */
  userCredential: { connected: boolean; hint: string | null } | null;
}

export interface McpStatus {
  canManage: boolean;
  servers: McpServerStatus[];
  /** Enabled per-user servers the caller has not connected yet. */
  userConnectionsNeeded: number;
}

export interface McpServerInput {
  name: string;
  slug: string;
  url: string;
  transport?: "http" | "sse";
  /** Omitted lets Bento probe the server and decide. */
  authType?: "none" | "api_key" | "oauth";
  credentialScope?: "org" | "user";
  /** A server only the creator's own runs get; any member may add one. */
  personal?: boolean;
  apiKeyHeader?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string;
}

export interface McpServerPatch {
  name?: string;
  url?: string;
  transport?: "http" | "sse";
  authType?: "none" | "api_key" | "oauth";
  credentialScope?: "org" | "user";
  enabled?: boolean;
  apiKeyHeader?: string;
  clientId?: string | null;
  clientSecret?: string | null;
  scopes?: string | null;
}

/**
 * An inbound MCP connection: a token an outside agent presents to
 * Bento's own MCP server. The raw token appears only in the create
 * response; rows carry a masked hint.
 */
export interface McpConnection {
  id: string;
  name: string;
  scope: "organization" | "projects";
  /** The pinned projects; name is null when one has left the organization. */
  projects: { id: string; name: string | null }[];
  tokenHint: string;
  mine: boolean;
  /** For an admin reading a teammate's connection, who owns it. */
  ownerName: string | null;
  lastUsedAt: string | null;
  requestCount: number;
  createdAt: string;
}

export interface McpConnectionList {
  canManage: boolean;
  connections: McpConnection[];
}

export interface McpConnectionInput {
  name: string;
  scope: "organization" | "projects";
  projectIds?: string[];
}

export interface McpConnectionCreated {
  id: string;
  name: string;
  scope: "organization" | "projects";
  projectIds: string[];
  tokenHint: string;
  /** Shown once; never retrievable again. */
  token: string;
}

export interface McpOAuthConsent {
  request: string;
  clientName: string;
  redirectUri: string;
}

export interface LinearTeamOption {
  id: string;
  key: string;
  name: string;
}

/** A project inside Linear, not a Bento project. */
export interface LinearProjectOption {
  id: string;
  name: string;
}

export interface LinearSettings {
  defaultProjectId?: string | null;
}

/** One project's Linear settings, both directions: only what was sent is written. */
export interface ProjectLinearSettings {
  createIssues?: boolean;
  teamId?: string | null;
  linearProjectId?: string | null;
  importTeamId?: string | null;
  importLinearProjectId?: string | null;
}

/** What the project settings PATCH answers with: the stored values. */
export interface ProjectLinearState {
  linearCreateIssues: boolean;
  linearTeamId: string | null;
  linearTeamKey: string | null;
  linearTeamName: string | null;
  linearProjectId: string | null;
  linearProjectName: string | null;
  linearImportTeamId: string | null;
  linearImportTeamKey: string | null;
  linearImportTeamName: string | null;
  linearImportProjectId: string | null;
  linearImportProjectName: string | null;
}

export interface LinearIssueOption {
  id: string;
  identifier: string;
  title: string;
  url: string;
  stateName: string;
  imported: boolean;
}

export interface LinearIssuePage {
  issues: LinearIssueOption[];
  endCursor: string | null;
  hasNextPage: boolean;
}

export interface GitHubRepository {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  url: string;
  cloneUrl: string;
  defaultBranch: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    // A refusal arrives as {"error":"..."}, and every client was
    // showing that envelope to a person. The sentence inside is the
    // message; the envelope was only ever transport.
    super(unwrapError(message));
    this.name = "ApiError";
  }
}

/**
 * The sentence inside a refusal body, whatever shape it arrived in.
 *
 * Handlers answer with {"error":"a sentence"}, but a request the
 * validator rejects answers with the ZodError itself under the same
 * key. String() on that object renders "[object Object]", which is
 * what every client used to show for a bad enum value.
 */
export function unwrapError(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (typeof error === "string") return error;
      if (error && typeof error === "object" && "issues" in error) {
        const summary = summariseIssues((error as { issues: unknown }).issues);
        if (summary) return summary;
      }
      return body;
    }
  } catch {
    // Not JSON: an HTML error page or a bare status line. Show as is.
  }
  return body;
}

/**
 * A validation failure as the fields it happened on. Three at most:
 * the rest of a long list scrolls the first one, which is usually the
 * one that was typed wrong.
 */
function summariseIssues(issues: unknown): string | null {
  if (!Array.isArray(issues) || issues.length === 0) return null;
  const lines = issues.slice(0, 3).map((raw) => {
    const issue = raw as { path?: unknown[]; message?: string; options?: unknown[]; received?: unknown };
    const field = Array.isArray(issue.path) ? issue.path.join(".") : "";
    const detail =
      Array.isArray(issue.options) && issue.options.length > 0
        ? `expected one of ${issue.options.join(", ")}`
        : issue.received === "undefined"
          ? "required"
          : (issue.message ?? "is not valid");
    return field ? `${field}: ${detail}` : detail;
  });
  const more = issues.length > lines.length ? `, and ${issues.length - lines.length} more` : "";
  return `${lines.join("; ")}${more}`;
}

/**
 * Shared REST client for the web app and TUI.
 *
 * Browsers authenticate with better-auth's session cookie (credentials:
 * include); the TUI and Mac app send a bearer token from the device
 * flow. Supplying a TokenStore switches on the bearer path.
 */
export class BentoClient {
  private baseUrl: string;
  private tokens: TokenStore | undefined;
  private fetchImpl: typeof fetch;
  private onBuild: ((build: string) => void) | undefined;
  private lastBuild: string | null = null;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.tokens = options.tokens;
    // Must be bound: an unbound window.fetch throws "Illegal invocation".
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.onBuild = options.onBuild;
  }

  /**
   * Every request goes through here: the bearer token or the cookie,
   * and the build header check before the status check, since a 404
   * from a renamed route is a deploy too.
   */
  private async send(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const token = await this.tokens?.get();
    if (token) headers.set("authorization", `Bearer ${token}`);
    const res = await this.fetchImpl(url, {
      ...init,
      headers,
      credentials: this.tokens ? "omit" : "include",
    });
    const build = res.headers.get(BUILD_HEADER);
    if (build && build !== this.lastBuild) {
      this.lastBuild = build;
      this.onBuild?.(build);
    }
    return res;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await this.send(`${this.baseUrl}${path}`, { ...init, headers });
    if (!res.ok) {
      const body = await res.text();
      throw new ApiError(res.status, body || res.statusText);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  getAccountSession() {
    return this.request<AccountSession | null>("/api/auth/get-session");
  }
  async signOut() {
    await this.request("/api/auth/sign-out", { method: "POST", body: "{}" });
    await this.tokens?.set(null);
  }
  listOrganizations() {
    return this.request<Organization[]>("/api/auth/organization/list");
  }
  getOrganization(organizationId: string) {
    return this.request<OrganizationDetails>(
      `/api/auth/organization/get-full-organization?${new URLSearchParams({ organizationId, membersLimit: "100" })}`,
    );
  }
  createOrganization(name: string, slug: string) {
    return this.request<Organization>("/api/auth/organization/create", {
      method: "POST",
      body: JSON.stringify({ name, slug, keepCurrentActiveOrganization: true }),
    });
  }
  setActiveOrganization(organizationId: string | null) {
    return this.request("/api/auth/organization/set-active", {
      method: "POST",
      body: JSON.stringify({ organizationId }),
    });
  }
  deleteOrganization(organizationId: string) {
    return this.request("/api/auth/organization/delete", {
      method: "POST",
      body: JSON.stringify({ organizationId }),
    });
  }
  inviteMember(organizationId: string, email: string, role: string) {
    return this.request("/api/auth/organization/invite-member", {
      method: "POST",
      body: JSON.stringify({ organizationId, email, role }),
    });
  }
  updateMemberRole(organizationId: string, memberId: string, role: string) {
    return this.request("/api/auth/organization/update-member-role", {
      method: "POST",
      body: JSON.stringify({ organizationId, memberId, role }),
    });
  }
  removeMember(organizationId: string, memberIdOrEmail: string) {
    return this.request("/api/auth/organization/remove-member", {
      method: "POST",
      body: JSON.stringify({ organizationId, memberIdOrEmail }),
    });
  }
  cancelInvitation(invitationId: string) {
    return this.request("/api/auth/organization/cancel-invitation", {
      method: "POST",
      body: JSON.stringify({ invitationId }),
    });
  }
  listInvitations() {
    return this.request<OrganizationInvitation[]>("/api/auth/organization/list-user-invitations");
  }
  respondToInvitation(invitationId: string, accept: boolean) {
    return this.request(`/api/auth/organization/${accept ? "accept" : "reject"}-invitation`, {
      method: "POST",
      body: JSON.stringify({ invitationId }),
    });
  }
  requestAccountDeletion() {
    return this.request("/api/auth/delete-user", {
      method: "POST",
      body: JSON.stringify({ callbackURL: "/" }),
    });
  }
  updateAccountName(name: string) {
    return this.request("/api/auth/update-user", { method: "POST", body: JSON.stringify({ name }) });
  }
  getTeamPolicy() {
    return this.request<TeamPolicy>("/api/team/policy");
  }
  setTeamPolicy(restrictNetwork: boolean) {
    return this.request<Pick<TeamPolicy, "restrictNetwork" | "allowedHosts">>("/api/team/policy", {
      method: "PATCH",
      body: JSON.stringify({ restrictNetwork }),
    });
  }
  setTeamAllowedHosts(allowedHosts: string[]) {
    return this.request<Pick<TeamPolicy, "restrictNetwork" | "allowedHosts">>("/api/team/policy", {
      method: "PATCH",
      body: JSON.stringify({ allowedHosts }),
    });
  }
  /** Whether this team lets its members turn on beta features, and whether the caller may change that. */
  getTeamBeta() {
    return this.request<{ allowed: boolean; canEdit: boolean }>("/api/team/beta");
  }
  /** Owners and admins only. */
  setTeamBeta(allowed: boolean) {
    return this.request<{ allowed: boolean }>("/api/team/beta", {
      method: "PATCH",
      body: JSON.stringify({ allowed }),
    });
  }
  getTeamHours(from: string, to: string) {
    return this.request<{ features: { featureId: string; title: string; agentHours: number }[] }>(
      `/api/team/hours?${new URLSearchParams({ from, to })}`,
    );
  }
  getBillingPlan() {
    return this.request<PlanState>("/api/billing/plan");
  }
  createBillingPortal() {
    return this.request<{ url?: string }>("/api/billing/portal", { method: "POST", body: "{}" });
  }
  checkoutPlan(plan: string, overagePolicy: "stop" | "allow") {
    return this.request<{ url?: string }>("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan, overagePolicy }),
    });
  }
  setOveragePolicy(policy: "stop" | "allow") {
    return this.request("/api/billing/overage-policy", { method: "POST", body: JSON.stringify({ policy }) });
  }
  setOverageCeiling(ceilingUsd: number | null) {
    return this.request("/api/billing/overage-ceiling", {
      method: "POST",
      body: JSON.stringify({ ceilingUsd }),
    });
  }
  contactSales(message: string, email?: string, company?: string) {
    return this.request("/api/billing/contact-sales", {
      method: "POST",
      body: JSON.stringify({ message, email, company }),
    });
  }

  /**
   * The same request path, for routes whose body is a document rather
   * than JSON. Kept separate so `request` can go on assuming JSON.
   */
  private async requestText(path: string, init: RequestInit = {}): Promise<string> {
    const res = await this.send(`${this.baseUrl}${path}`, init);
    const body = await res.text();
    if (!res.ok) throw new ApiError(res.status, body || res.statusText);
    return body;
  }

  /** The whole pipeline as a YAML document: stages, agents, commands. */
  exportPipeline(projectId: string) {
    return this.requestText(`/api/projects/${projectId}/pipeline/export`);
  }

  /** Applies one. Stages are matched by slug, so a live board keeps its cards. */
  importPipeline(projectId: string, yaml: string) {
    return this.request<{
      stages: number;
      agents: number;
      removedStages: string[];
      skippedRepositories: string[];
    }>(`/api/projects/${projectId}/pipeline/import`, {
      method: "POST",
      headers: { "content-type": "application/yaml" },
      body: yaml,
    });
  }

  /** Every named agent as a YAML document: tool, model, skill. */
  exportAgents() {
    return this.requestText("/api/profiles/export");
  }

  /** Applies one. Agents are matched by name, so importing twice edits rather than duplicating. */
  importAgents(yaml: string) {
    return this.request<{ agents: number }>("/api/profiles/import", {
      method: "POST",
      headers: { "content-type": "application/yaml" },
      body: yaml,
    });
  }

  health() {
    return this.request<{
      ok: boolean;
      mode: string;
      driver: string;
      /** Remote providers this server can run, beside the default in `driver`. */
      selectableSandboxProviders?: string[];
      /**
       * The console build the server serves, when it serves one. The
       * same value rides on every API response as `x-bento-build`.
       */
      build?: string;
      /**
       * Whether the server can mail the contact form. False sends the
       * console's contact dialog to GitHub issues instead.
       */
      contact?: boolean;
      /** Which social logins the server is configured for (multi mode). */
      social?: { github: boolean; google: boolean };
      /**
       * Public PostHog project token. Present only in multi mode when
       * the server has a key. The console uses it for exception
       * capture. A project token is designed to be in the browser; it
       * is not a secret. Local mode omits this so the console never
       * phones home.
       */
      posthog?: { apiKey: string; host: string; environment: string };
    }>("/api/health");
  }

  /**
   * Permanent feature flags for the signed-in user. New product that
   * is not ready for everyone is gated on `betaTesters`.
   */
  flags() {
    return this.request<FlagSnapshot>("/api/flags");
  }

  /** Asks to be let in to swarms on hosted Bento. */
  joinSwarmWaitlist() {
    return this.request<{ ok: true; alreadyJoined: boolean }>("/api/swarm-waitlist", { method: "POST" });
  }

  listProjects() {
    return this.request<Project[]>("/api/projects");
  }

  /**
   * `localPath` is the single repository shorthand; `repositories` is
   * for a project spanning several, which become one workspace per
   * card with a worktree each. Give one or the other.
   */
  createProject(input: {
    name: string;
    localPath?: string;
    defaultBranch?: string;
    repositories?: {
      name?: string;
      localPath?: string;
      repoUrl?: string;
      githubRepoId?: string;
      defaultBranch?: string;
    }[];
  }) {
    return this.request<Project>("/api/projects", { method: "POST", body: JSON.stringify(input) });
  }

  /**
   * The project's own settings: its name, and whether an arriving
   * Linear issue starts its pipeline. Only what is passed is written.
   */
  updateProject(projectId: string, patch: { name?: string; autoStartPipeline?: boolean }) {
    return this.request<Project>(`/api/projects/${projectId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  /**
   * The project and everything on its board. Refused with 409 while an
   * agent is still working a card.
   */
  deleteProject(projectId: string) {
    return this.request<{ ok: boolean; deletedCards: number }>(`/api/projects/${projectId}`, {
      method: "DELETE",
    });
  }

  /** Every conversation in the project, newest activity first. */
  listSessions(projectId: string) {
    return this.request<{ sessions: ProjectSession[] }>(`/api/projects/${projectId}/sessions`);
  }

  /**
   * Starts a conversation with an agent without a stage: the chosen
   * coding agent and model, given this message. The session is a card
   * in the backlog, which the answer names.
   */
  startSession(projectId: string, input: { cli: AgentCli; model: string; prompt: string; title?: string }) {
    return this.request<{ featureId: string; run: AgentRun }>(`/api/projects/${projectId}/sessions`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  getPipeline(projectId: string) {
    return this.request<Pipeline>(`/api/projects/${projectId}/pipeline`);
  }

  listRepositories(projectId: string) {
    return this.request<Repository[]>(`/api/projects/${projectId}/repositories`);
  }

  /** A project can span several checkouts, each its own worktree. */
  addRepository(
    projectId: string,
    input: {
      localPath?: string;
      name?: string;
      repoUrl?: string;
      githubRepoId?: string;
      defaultBranch?: string;
      setupCommand?: string | null;
      testCommand?: string | null;
    },
  ) {
    return this.request<Repository>(`/api/projects/${projectId}/repositories`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /**
   * The setup and test commands and the base branch, changed without
   * re-adding the checkout. A blank base branch asks the checkout for
   * its default again.
   */
  updateRepository(
    projectId: string,
    repositoryId: string,
    input: { setupCommand?: string | null; testCommand?: string | null; defaultBranch?: string },
  ) {
    return this.request<Repository>(`/api/projects/${projectId}/repositories/${repositoryId}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  /** Which coding agents this deployment can start, and how to install the rest. */
  listAgentTools() {
    return this.request<AgentTool[]>("/api/profiles/tools");
  }

  githubStatus() {
    return this.request<GitHubConnection>("/api/github/status");
  }

  /** An issue report or feature request, mailed to the operator. */
  sendContact(input: { kind: "issue" | "feature"; message: string }) {
    return this.request<{ ok: boolean }>("/api/contact", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** The whole order at once, so positions stay unique and contiguous. */
  reorderStages(pipelineId: string, stageIds: string[]) {
    return this.request<{ stageIds: string[] }>("/api/stages/reorder", {
      method: "POST",
      body: JSON.stringify({ pipelineId, stageIds }),
    });
  }

  /** What Bento puts into a pull request, as opposed to how it signs in. */
  githubSettings() {
    return this.request<{ includeStageNotesInPr: boolean; canManage: boolean }>("/api/github/settings");
  }

  setGitHubSettings(input: { includeStageNotesInPr: boolean }) {
    return this.request<{ includeStageNotesInPr: boolean }>("/api/github/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  startGitHubInstall() {
    return this.request<{ url: string }>("/api/github/install", { method: "POST" });
  }

  /** Installations of the App this user could connect: the after-the-fact
      path for installs a GitHub owner approved from a request. */
  listGitHubInstallations() {
    return this.request<GitHubInstallationOption[]>("/api/github/installations");
  }

  connectGitHubInstallation(installationId: string) {
    return this.request<{ ok: boolean }>("/api/github/connect", {
      method: "POST",
      body: JSON.stringify({ installationId }),
    });
  }

  listGitHubRepositories() {
    return this.request<GitHubRepository[]>("/api/github/repositories");
  }

  disconnectGitHub() {
    return this.request<{ ok: boolean }>("/api/github/installation", { method: "DELETE" });
  }

  linearStatus() {
    return this.request<LinearConnection>("/api/linear/status");
  }

  connectLinear(apiKey: string) {
    return this.request<{ connected: boolean; webhook: boolean }>("/api/linear/connect", {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    });
  }

  disconnectLinear() {
    return this.request<{ ok: boolean }>("/api/linear/connect", { method: "DELETE" });
  }

  listLinearTeams() {
    return this.request<LinearTeamOption[]>("/api/linear/teams");
  }

  listLinearProjects(teamId: string) {
    return this.request<LinearProjectOption[]>(`/api/linear/projects?teamId=${encodeURIComponent(teamId)}`);
  }

  createLinearMapping(input: { linearTeamId: string; projectId: string }) {
    return this.request<LinearTeamMapping>("/api/linear/mappings", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  deleteLinearMapping(id: string) {
    return this.request<{ ok: boolean }>(`/api/linear/mappings/${id}`, { method: "DELETE" });
  }

  setLinearSettings(input: LinearSettings) {
    return this.request<Required<LinearSettings>>("/api/linear/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  setProjectLinearSettings(projectId: string, input: ProjectLinearSettings) {
    return this.request<ProjectLinearState>(
      `/api/linear/projects/${encodeURIComponent(projectId)}/settings`,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  listLinearIssues(teamId: string, after?: string) {
    const cursor = after ? `&after=${encodeURIComponent(after)}` : "";
    return this.request<LinearIssuePage>(`/api/linear/issues?teamId=${encodeURIComponent(teamId)}${cursor}`);
  }

  importLinearIssues(input: { issueIds: string[]; projectId: string }) {
    return this.request<{ imported: number }>("/api/linear/import", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  syncLinearNow() {
    return this.request<{ ok: boolean }>("/api/linear/sync", { method: "POST" });
  }

  mcpCatalog(search?: string) {
    const query = search ? `?search=${encodeURIComponent(search)}` : "";
    return this.request<McpCatalog>(`/api/mcp/catalog${query}`);
  }

  mcpStatus() {
    return this.request<McpStatus>("/api/mcp/status");
  }

  createMcpServer(input: McpServerInput) {
    return this.request<{ id: string }>("/api/mcp", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  updateMcpServer(id: string, patch: McpServerPatch) {
    return this.request<{ ok: boolean; reconnectRequired: boolean }>(`/api/mcp/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  deleteMcpServer(id: string) {
    return this.request<{ ok: boolean }>(`/api/mcp/${id}`, { method: "DELETE" });
  }

  setMcpApiKey(id: string, value: string) {
    return this.request<{ ok: boolean; hint: string }>(`/api/mcp/${id}/api-key`, {
      method: "POST",
      body: JSON.stringify({ value }),
    });
  }

  disconnectMcpCredential(id: string) {
    return this.request<{ ok: boolean }>(`/api/mcp/${id}/credential`, { method: "DELETE" });
  }

  startMcpConnect(id: string) {
    return this.request<{ url: string; authorizationHost: string }>(`/api/mcp/${id}/connect`, {
      method: "POST",
    });
  }

  disconnectMcpUserCredential(id: string) {
    return this.request<{ ok: boolean }>(`/api/mcp/${id}/user-credential`, { method: "DELETE" });
  }

  listMcpConnections() {
    return this.request<McpConnectionList>("/api/mcp-connections");
  }

  createMcpConnection(input: McpConnectionInput) {
    return this.request<McpConnectionCreated>("/api/mcp-connections", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  deleteMcpConnection(id: string) {
    return this.request<{ ok: boolean }>(`/api/mcp-connections/${id}`, { method: "DELETE" });
  }

  mcpOAuthConsent(request: string) {
    return this.request<McpOAuthConsent>(`/api/mcp-oauth/consent?request=${encodeURIComponent(request)}`);
  }

  approveMcpOAuthConsent(input: {
    request: string;
    name?: string;
    scope: "organization" | "projects";
    projectIds?: string[];
  }) {
    return this.request<{ redirect: string }>("/api/mcp-oauth/consent", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  denyMcpOAuthConsent(request: string) {
    return this.request<{ redirect: string }>("/api/mcp-oauth/deny", {
      method: "POST",
      body: JSON.stringify({ request }),
    });
  }

  slackStatus() {
    return this.request<SlackConnection>("/api/slack/status");
  }

  startSlackInstall() {
    return this.request<{ url: string }>("/api/slack/install", { method: "POST" });
  }

  disconnectSlack() {
    return this.request<{ ok: boolean }>("/api/slack/installation", { method: "DELETE" });
  }

  setSlackSettings(input: { defaultProjectId: string | null }) {
    return this.request<{ defaultProjectId: string | null }>("/api/slack/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  removeRepository(projectId: string, repositoryId: string) {
    return this.request<{ ok: boolean }>(`/api/projects/${projectId}/repositories/${repositoryId}`, {
      method: "DELETE",
    });
  }

  listFeatures(projectId: string) {
    return this.request<Feature[]>(`/api/features?projectId=${encodeURIComponent(projectId)}`);
  }

  /**
   * Every card's newest run status and latest spoken line, in one
   * request.
   *
   * A client that polls needs this for the whole board, not for the
   * card someone happens to have selected: a board where four of five
   * cards claim to be idle while their agents work is worse than no
   * status at all. The line snapshot already carries it, so this reads
   * that rather than asking per card and growing with the board.
   */
  async getBoardSnapshot(
    projectId: string,
  ): Promise<{ statuses: Record<string, string>; outputs: Record<string, string> }> {
    const res = await this.send(`${this.baseUrl}/api/projects/${projectId}/board/plain`);
    if (!res.ok) throw new ApiError(res.status, (await res.text()) || res.statusText);
    const statuses: Record<string, string> = {};
    const outputs: Record<string, string> = {};
    for (const line of (await res.text()).split("\n")) {
      const [kind, id, , , runStatus, , , output] = line.split("|");
      if (kind !== "feature" || !id) continue;
      if (runStatus && runStatus !== "-") statuses[id] = runStatus;
      if (output && output !== "-") outputs[id] = output;
    }
    return { statuses, outputs };
  }

  /** Just the statuses of the board snapshot, for polling clients. */
  async getRunStatuses(projectId: string): Promise<Record<string, string>> {
    return (await this.getBoardSnapshot(projectId)).statuses;
  }

  /**
   * `parentId` files the card as a part of another one, which is what
   * a split produces. Refused with 400 when that card is in another
   * project, already at the depth limit, or already full.
   */
  createFeature(input: { projectId: string; title: string; description?: string; parentId?: string }) {
    return this.request<Feature>("/api/features", { method: "POST", body: JSON.stringify(input) });
  }

  /**
   * The group a card belongs to: the card a split started from, and
   * every card it produced. Null when this card is neither, which is
   * most cards. Answers 404 for users not on the beta flag.
   */
  relatedFeatures(featureId: string) {
    return this.request<RelatedGroup | null>(`/api/features/${featureId}/related`);
  }

  getFeature(featureId: string) {
    return this.request<
      Feature & {
        runs: AgentRun[];
        pullRequests: FeaturePullRequest[];
        /** Every pull request the card has opened, newest first. */
        pullRequestHistory: FeaturePullRequestRecord[];
      }
    >(`/api/features/${featureId}`);
  }

  /**
   * Removes the card, its runs and their transcripts, and the sandbox
   * it was worked in. The branch and any pull request are left alone.
   * Refused with 409 while an agent works the card, and answered 404
   * for a card that is already gone.
   */
  deleteFeature(featureId: string) {
    return this.request<{ ok: boolean }>(`/api/features/${featureId}`, { method: "DELETE" });
  }

  advanceFeature(featureId: string) {
    return this.request<Feature>(`/api/features/${featureId}/advance`, { method: "POST" });
  }

  approveFeature(featureId: string) {
    return this.request<{ feature: Feature; gateChecks: unknown[] }>(`/api/features/${featureId}/approve`, {
      method: "POST",
    });
  }

  /** Rejects a manual gate, sending the card back for rework. */
  rejectFeature(featureId: string, reason?: string) {
    const query = reason ? `?reason=${encodeURIComponent(reason)}` : "";
    return this.request<Feature>(`/api/features/${featureId}/reject${query}`, { method: "POST" });
  }

  /**
   * Puts the card in any stage, or the backlog with null. Forward
   * behaves like advance, backward like send-back (the previous agent
   * stops, the destination waits for a conversation); no approval is
   * recorded either way.
   */
  moveFeature(featureId: string, stageId: string | null) {
    return this.request<Feature>(`/api/features/${featureId}/move`, {
      method: "POST",
      body: JSON.stringify({ stageId }),
    });
  }

  /** Sends the card back one stage, for work that needs redoing. */
  moveFeatureBack(featureId: string) {
    return this.request<Feature>(`/api/features/${featureId}/back`, { method: "POST" });
  }

  /**
   * Marks the card done from whatever stage it is in, skipping the rest
   * of the pipeline. It keeps that stage, so reopening returns it there.
   */
  finishFeature(featureId: string) {
    return this.request<Feature>(`/api/features/${featureId}/finish`, { method: "POST" });
  }

  /** Stops a running agent so a person can take over. */
  cancelRun(runId: string) {
    return this.request<AgentRun>(`/api/runs/${runId}/cancel`, { method: "POST" });
  }

  /**
   * Stops the turn the agent is working on and keeps the run open for
   * the next message. A card's live session on an agent that can.
   * `interrupted` is false when there was nothing to stop: the agent was
   * already waiting ("waiting"), or the session was closing ("closed").
   * "requested" went to another server, whose turn state follows.
   */
  interruptRun(runId: string) {
    return this.request<{ interrupted: boolean; outcome: "sent" | "stopped" | "waiting" | "closed" | "requested" }>(
      `/api/runs/${runId}/interrupt`,
      { method: "POST" },
    );
  }

  /** The agent's questions waiting on a person. */
  listRunQuestions(runId: string) {
    return this.request<RunQuestion[]>(`/api/runs/${runId}/questions`);
  }

  /** Answers one of the agent's questions; see QuestionChoice. */
  answerRunQuestion(runId: string, questionId: string, answers: QuestionChoice[]) {
    return this.request<{ answered: true; answers: Record<string, string> }>(
      `/api/runs/${runId}/questions/${questionId}/answer`,
      { method: "POST", body: JSON.stringify({ answers }) },
    );
  }

  /** Everything that has happened to this feature, oldest first. */
  getHistory(featureId: string) {
    return this.request<FeatureEvent[]>(`/api/features/${featureId}/history`);
  }

  /** Appends a stage to a pipeline; it starts manual with no agent. */
  createStage(pipelineId: string, name: string) {
    return this.request<Stage>("/api/stages", { method: "POST", body: JSON.stringify({ pipelineId, name }) });
  }

  /** Removes an empty stage; refused while cards are in it. */
  deleteStage(stageId: string) {
    return this.request<{ ok: boolean }>(`/api/stages/${stageId}`, { method: "DELETE" });
  }

  getGate(featureId: string) {
    return this.request<GateState>(`/api/features/${featureId}/gate`);
  }

  /**
   * Says something to the card's agent. Resumes the latest session
   * immediately when the agent is idle; queues for delivery at the end
   * of the run when it is working. The result says which happened.
   */
  messageFeature(featureId: string, text: string, attachments?: { name: string; mime: string; data: string }[]) {
    return this.request<{
      queued: boolean;
      /** True when a live session took the message mid-run. */
      live?: boolean;
      /** How that session treats it: steered into the work, or read after this turn. */
      delivery?: "steer" | "queue";
      run?: AgentRun;
    }>(`/api/features/${featureId}/message`, {
      method: "POST",
      body: JSON.stringify({ text, ...(attachments?.length ? { attachments } : {}) }),
    });
  }

  /**
   * Every finished run's events in order, with who spoke them, plus
   * the messages still waiting for an agent (queued on the card or
   * sent to a run that has not confirmed a turn yet).
   */
  getConversation(featureId: string) {
    return this.request<{
      blocks: ConversationBlock[];
      pending: { id: string; text: string; status: "queued" | "sent"; createdAt: string }[];
    }>(`/api/features/${featureId}/conversation`);
  }

  /**
   * A page of a finished run's events before a sequence number: what
   * the conversation left out of a long run's block, oldest first.
   */
  getEventsBefore(runId: string, seq: number, limit = 200, signal?: AbortSignal) {
    return this.request<{ events: RecordedRunEvent[]; firstSeq: number | null; earlier: number }>(
      `/api/runs/${runId}/events/before?seq=${seq}&limit=${limit}`,
      signal ? { signal } : {},
    );
  }

  /** Committed work: per-repo diffs and the stage write-ups, from the feature branch. */
  getChanges(featureId: string) {
    return this.request<FeatureChanges>(`/api/features/${featureId}/changes`);
  }

  /** The card's artifacts, newest first: write-ups, mockups, screenshots. */
  listArtifacts(featureId: string) {
    return this.request<RunArtifact[]>(`/api/features/${featureId}/artifacts`);
  }

  /** Every card in a project that has pipeline artifacts, newest activity first. */
  listProjectArtifacts(projectId: string) {
    return this.request<ProjectArtifactCard[]>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts`,
    );
  }

  /** One artifact's body as text, for the kinds the console renders itself. */
  getArtifactText(artifactId: string) {
    return this.requestText(`/api/artifacts/${artifactId}/content`);
  }

  /** Binary download for bearer-token clients. Never execute these bytes. */
  async getArtifactBytes(
    artifactId: string,
    options: { signal?: AbortSignal; maxBytes?: number } = {},
  ): Promise<Uint8Array> {
    const response = await this.send(this.artifactContentUrl(artifactId), {
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw new ApiError(response.status, await response.text());
    if (options.maxBytes === undefined) return new Uint8Array(await response.arrayBuffer());
    const limit = options.maxBytes;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      await response.body?.cancel();
      throw new Error("Invalid artifact size limit.");
    }
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new Error("Artifact exceeds the preview size limit. Save it to inspect it.");
    }
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error("Artifact exceeds the preview size limit. Save it to inspect it.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  /**
   * One artifact's metadata, for a tab that opens the viewer by id
   * rather than from a card's already-loaded list.
   */
  getArtifact(artifactId: string) {
    return this.request<RunArtifact>(`/api/artifacts/${artifactId}`);
  }

  /**
   * Where an artifact's bytes are served. For <img> tags and download
   * links in the browser, which ride the session cookie; bearer-token
   * clients fetch through getArtifactText instead.
   */
  artifactContentUrl(artifactId: string): string {
    return `${this.baseUrl}/api/artifacts/${artifactId}/content`;
  }

  /* ---------------------------------------------------------------- *
   * Swarms.
   *
   * The same routes the console uses, so a terminal and a browser are
   * looking at one thing. Every one of them is behind the beta gate on
   * the server and answers 404 to anybody not on it, which is what a
   * caller sees when swarms are not available to them.
   * ---------------------------------------------------------------- */

  /** This project's swarms, newest first, with the counts a list shows. */
  listSwarms(projectId: string) {
    return this.request<SwarmSummaryRow[]>(`/api/swarms?projectId=${encodeURIComponent(projectId)}`);
  }

  /** One swarm with its plan, its active runs, and its merge queue. */
  getSwarm(swarmId: string) {
    return this.request<SwarmDetailResponse>(`/api/swarms/${swarmId}`);
  }

  /** Starts a swarm off, which puts its planner to work at once. */
  createSwarm(input: {
    projectId: string;
    title: string;
    goal?: string;
    plannerProfileId?: string;
    workerProfileId?: string;
    maxWorkers?: number;
    budgetUsd?: number | null;
    timeLimitMin?: number | null;
    /** A branch that already exists, to carry on from. */
    startBranch?: string;
    /** A change to the code, or a document. Fixed once the swarm exists. */
    deliverable?: "code" | "document";
    /** The agent that reads the finished branch before it is done. */
    judgeProfileId?: string | null;
    /** A command that has to pass on the finished branch. */
    completionCommand?: string | null;
    /** 1: one planner writes the whole plan. More allows sub planners. */
    maxPlanDepth?: number;
    plannerInstructions?: string | null;
    workerInstructions?: string | null;
    /**
     * "existing" says the person already has a plan, in the sources
     * below or in the goal, and the planner builds the tree from it
     * rather than planning from scratch. Absent is "goal".
     */
    planMode?: "goal" | "existing";
    /**
     * Files as text, PDFs and images as base64 bytes with their media
     * type, and addresses the server fetches itself.
     */
    planSources?: (
      | { kind: "file"; name: string; content: string }
      | { kind: "file"; name: string; data: string; mime: string }
      | { kind: "website"; url: string }
    )[];
  }) {
    return this.request<SwarmRow & { plannerRunId: string | null }>("/api/swarms", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** Says the plan is worth running. Resuming a paused swarm is the same door. */
  startSwarm(swarmId: string) {
    return this.request<SwarmRow>(`/api/swarms/${swarmId}/start`, { method: "POST" });
  }

  /**
   * Stops a swarm for good, agents included.
   *
   * Not a pause: pausing lets the workers that are mid task finish,
   * and this stops them where they are, because a person who pressed
   * stop is not asking to keep paying for the turn in flight.
   */
  stopSwarm(swarmId: string) {
    return this.request<SwarmRow>(`/api/swarms/${swarmId}/cancel`, { method: "POST" });
  }

  /**
   * Takes a finished swarm up again with a follow up, on the same
   * branch, so the pull requests it already opened are updated rather
   * than joined by a second set.
   */
  reopenSwarm(
    swarmId: string,
    input: { instruction: string; budgetUsd?: number | null; timeLimitMin?: number | null },
  ) {
    return this.request<{ swarm: SwarmRow; followUpTaskId: string; followUp: number }>(
      `/api/swarms/${swarmId}/reopen`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  /** Pushes the card's branch and opens (or updates) its pull requests. */
  publishFeature(featureId: string) {
    return this.request<{
      published: { name: string; repoUrl: string; prNumber: number; url: string; draft?: boolean }[];
      failures: { name: string; reason: string }[];
      rebaseRun: AgentRun | null;
    }>(`/api/features/${featureId}/publish`, { method: "POST" });
  }

  recheckGate(featureId: string) {
    return this.request<Feature>(`/api/features/${featureId}/recheck`, { method: "POST" });
  }

  /** Asks GitHub whether each of the card's pull requests merges cleanly. */
  getMergeStatus(featureId: string, includeHistory = false) {
    return this.request<FeatureMergeStatus[]>(
      `/api/features/${featureId}/merge-status${includeHistory ? "?history=all" : ""}`,
    );
  }

  /**
   * Asks GitHub how each pull request the card has opened ended:
   * merged, open, closed without merging, or unknown.
   */
  getPullRequestStatus(featureId: string) {
    return this.request<FeaturePullRequestStatus[]>(`/api/features/${featureId}/pull-request-status`);
  }

  /** Asks GitHub how CI checks on each pull request head are doing. */
  getCheckStatus(featureId: string, includeHistory = false) {
    return this.request<FeatureCheckStatus[]>(
      `/api/features/${featureId}/check-status${includeHistory ? "?history=all" : ""}`,
    );
  }

  /**
   * Starts a run that fixes failing CI checks GitHub is reporting; the
   * server publishes when the run finishes. Refused with 409 when no
   * checks are failing or an agent is already working the card.
   */
  fixCiTests(featureId: string) {
    return this.request<AgentRun>(`/api/features/${featureId}/fix-ci-tests`, { method: "POST" });
  }

  /**
   * Starts a run that rebases the card's branch onto the latest base
   * branch and resolves the conflicts GitHub is reporting; the server
   * force pushes the result with lease protection when the run
   * finishes. Refused with 409 when nothing conflicts or an agent is
   * already working the card.
   */
  resolveConflicts(featureId: string) {
    return this.request<AgentRun>(`/api/features/${featureId}/resolve-conflicts`, { method: "POST" });
  }

  linkPullRequest(featureId: string, prNumber: number) {
    return this.request<Feature>(`/api/features/${featureId}/link-pr`, {
      method: "POST",
      body: JSON.stringify({ prNumber }),
    });
  }

  listAgentAccounts() {
    return this.request<{ accounts: { id: string; provider: "anthropic" | "openai-codex"; reconnectRequired: boolean; updatedAt: string }[] }>("/api/agent-accounts");
  }

  connectAgentAccount(provider: "anthropic" | "openai-codex") {
    return this.request<{ id: string; url: string; userCode: string | null; interval: number; expiresAt: string }>(`/api/agent-accounts/${provider}/login`, { method: "POST", body: "{}" });
  }

  completeAgentAccount(provider: "anthropic" | "openai-codex", id: string, code?: string) {
    return this.request<{ status: "pending" | "connected" }>(`/api/agent-accounts/${provider}/complete`, { method: "POST", body: JSON.stringify({ id, code }) });
  }

  cancelAgentAccountLogin(provider: "anthropic" | "openai-codex", id: string) {
    return this.request<{ ok: boolean }>(`/api/agent-accounts/${provider}/login/${id}`, { method: "DELETE" });
  }

  disconnectAgentAccount(provider: "anthropic" | "openai-codex") {
    return this.request<{ ok: boolean }>(`/api/agent-accounts/${provider}`, { method: "DELETE" });
  }

  listSecrets() {
    return this.request<{
      secrets: { id: string; name: string; hint: string; scope: "user" | "org" }[];
      canManage: boolean;
      canManagePersonal: boolean;
      canManageOrg: boolean;
      canShareWithOrg: boolean;
    }>("/api/secrets");
  }

  listCustomProviders() {
    return this.request<{ providers: CustomModelProvider[]; canManage: boolean }>("/api/custom-providers");
  }

  createCustomProvider(input: CustomModelProviderInput) {
    return this.request<CustomModelProvider>("/api/custom-providers", { method: "POST", body: JSON.stringify(input) });
  }

  updateCustomProvider(id: string, input: CustomModelProviderInput) {
    return this.request<CustomModelProvider>(`/api/custom-providers/${id}`, { method: "PUT", body: JSON.stringify(input) });
  }

  deleteCustomProvider(id: string) {
    return this.request<{ ok: boolean }>(`/api/custom-providers/${id}`, { method: "DELETE" });
  }

  saveCustomProviderKey(id: string, apiKey: string, scope: "user" | "org" = "user") {
    return this.request<CustomModelProvider>(`/api/custom-providers/${id}/key`, { method: "PUT", body: JSON.stringify({ apiKey, scope }) });
  }

  deleteCustomProviderKey(id: string, scope: "user" | "org" = "user") {
    return this.request<{ ok: boolean }>(`/api/custom-providers/${id}/key?scope=${scope}`, { method: "DELETE" });
  }

  /** Values are write only: nothing reads a secret back. */
  createSecret(input: { name: string; value: string; scope?: "user" | "org" }) {
    return this.request<{ id: string; name: string; hint: string }>("/api/secrets", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  deleteSecret(secretId: string) {
    return this.request<{ ok: boolean }>(`/api/secrets/${secretId}`, { method: "DELETE" });
  }

  /**
   * The model list the server is serving. Public. Newer than the
   * snapshot bundled in this client once a refresh has landed.
   */
  getModelCatalog() {
    return this.request<CatalogProvider[]>("/api/catalog/models");
  }

  /**
   * The models one coding agent offers: its own CLI's list where a local
   * server could ask it (`source: "cli"`), else the catalog's providers
   * for that tool. Cached on the server for a day. Public.
   */
  getAgentModels(cli: AgentCli, options: { refresh?: boolean } = {}) {
    const query = options.refresh ? "?refresh=1" : "";
    return this.request<AgentModels>(`/api/catalog/models/${encodeURIComponent(cli)}${query}`);
  }

  /**
   * Settings belonging to the machine the server runs on, and which
   * agent logins that machine has. Local mode only: a shared server
   * reports mode "multi" and nothing else.
   */
  getMachineSettings() {
    return this.request<{
      mode: "local" | "multi";
      shareAgentAuth: boolean;
      pinnedByEnv?: boolean;
      /** What is stored here, which the environment can still override. */
      gitAuthorName?: string;
      gitAuthorEmail?: string;
      /** What a commit would actually say, from whichever source wins. */
      gitIdentity?: { name: string; email: string } | null;
      logins: { cli: string; signedIn: boolean; detail?: string }[];
      /**
       * Whether the server can offer its machine's login at all. False
       * when the server runs in a container, whose home holds nobody's
       * login. Optional: an older server does not send it, and the
       * console treats only an explicit false as "hide".
       */
      canShareMachineLogin?: boolean;
      claude?: { loggedIn: boolean; subscriptionType?: string; email?: string } | null;
    }>("/api/settings");
  }

  setShareAgentAuth(shareAgentAuth: boolean) {
    return this.request<{ shareAgentAuth: boolean }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ shareAgentAuth }),
    });
  }

  /** Who agent commits are attributed to. Blank clears it. */
  setGitIdentity(input: { gitAuthorName: string; gitAuthorEmail: string }) {
    return this.request<{ gitAuthorName: string; gitAuthorEmail: string }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  }

  /**
   * Agent spend for a project. `runsWithoutCost` matters: the total
   * only covers tools that report one, and most do not. `byFeature`
   * is every card, so a spend page can sort without a second fetch.
   */
  getUsage(projectId: string) {
    return this.request<ProjectUsage>(`/api/projects/${projectId}/usage`);
  }

  /**
   * Cards completed over the asked-for window, bucketed server-side so
   * the chart never re-derives week or month boundaries.
   */
  getCompletions(projectId: string, range: CompletionRange) {
    return this.request<ProjectCompletions>(`/api/projects/${projectId}/completions?range=${range}`);
  }

  /**
   * The Analytics page's figures for one window: a preset, or two
   * dates. Everything in the answer covers that one window.
   */
  getAnalytics(projectId: string, query: AnalyticsQuery) {
    const params = new URLSearchParams("range" in query ? { range: query.range } : { from: query.from, to: query.to });
    return this.request<ProjectAnalytics>(`/api/projects/${projectId}/analytics?${params}`);
  }

  listProfiles() {
    return this.request<AgentProfile[]>("/api/profiles");
  }

  /** Whether Browse can open the OS folder dialog through this server (local mode). */
  folderPickerStatus() {
    return this.request<{ available: boolean }>("/api/settings/folder-picker");
  }

  /** Opens the OS folder dialog on the server's machine. Null when cancelled. */
  pickFolder() {
    return this.request<{ path: string | null }>("/api/settings/folder-picker", { method: "POST", body: "{}" });
  }

  /** Whether the console should open the onboarding walkthrough for this person. */
  getOnboarding() {
    return this.request<{ walkthrough: boolean }>("/api/account/onboarding");
  }

  /** Off once skipped or finished; on again from Settings, Account. */
  setOnboarding(walkthrough: boolean) {
    return this.request<{ walkthrough: boolean }>("/api/account/onboarding", {
      method: "PATCH",
      body: JSON.stringify({ walkthrough }),
    });
  }

  /** Whether the board's mascots come out for this person. Beta testers only. */
  getMascots() {
    return this.request<{ show: boolean }>("/api/account/mascots");
  }

  /** Off once dismissed on the board; on again from Settings, Account. */
  setMascots(show: boolean) {
    return this.request<{ show: boolean }>("/api/account/mascots", {
      method: "PATCH",
      body: JSON.stringify({ show }),
    });
  }

  /**
   * Turns beta features on or off for this person, on a hosted server.
   * Read it back from `flags()`, which also says whether the team allows it.
   */
  setBetaFeatures(enabled: boolean) {
    return this.request<{ enabled: boolean }>("/api/account/beta", {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    });
  }

  createProfile(input: { name: string; cli: string; model: string; skill?: string }) {
    return this.request<AgentProfile>("/api/profiles", { method: "POST", body: JSON.stringify(input) });
  }

  /**
   * Changes an agent in place. Every stage pointing at it follows,
   * which is the difference between editing one and replacing it.
   */
  updateProfile(
    profileId: string,
    changes: { name?: string; cli?: string; model?: string; extraArgs?: string[]; skill?: string | null },
  ) {
    return this.request<AgentProfile>(`/api/profiles/${profileId}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    });
  }

  deleteProfile(profileId: string) {
    return this.request<{ ok: boolean }>(`/api/profiles/${profileId}`, { method: "DELETE" });
  }

  updateStage(
    stageId: string,
    patch: {
      name?: string;
      description?: string;
      defaultAgentProfileId?: string | null;
      gateType?: "manual" | "auto";
      gateCriteria?: GateCriteria;
      createPr?: boolean;
    },
  ) {
    return this.request<Stage>(`/api/stages/${stageId}`, { method: "PATCH", body: JSON.stringify(patch) });
  }

  startRun(input: { featureId: string; agentProfileId: string; stageId?: string; prompt?: string }) {
    return this.request<AgentRun>("/api/runs", { method: "POST", body: JSON.stringify(input) });
  }

  resumeRun(runId: string, prompt: string) {
    return this.request<AgentRun>(`/api/runs/${runId}/resume`, {
      method: "POST",
      body: JSON.stringify({ prompt }),
    });
  }

  /** Restores the sandbox to the snapshot taken before this run. */
  rollbackRun(runId: string) {
    return this.request<{ ok: boolean; restoredTo: string }>(`/api/runs/${runId}/rollback`, {
      method: "POST",
    });
  }

  getRun(runId: string) {
    return this.request<AgentRun>(`/api/runs/${runId}`);
  }

  /** Plain text transcript with a cursor, for clients that cannot hold SSE. */
  async getTranscript(
    runId: string,
    since = 0,
  ): Promise<{ cursor: number; status: string; lines: string[] }> {
    const res = await this.send(`${this.baseUrl}/api/runs/${runId}/transcript?since=${since}`);
    if (!res.ok) throw new ApiError(res.status, res.statusText);
    const text = await res.text();
    const [header = "cursor|0|unknown", ...lines] = text.split("\n");
    const [, cursor = "0", status = "unknown"] = header.split("|");
    return { cursor: Number(cursor), status, lines };
  }

  /**
   * Streams a run's events. Replays from `since`, then follows live
   * until the run ends. Returns a function that stops the stream.
   *
   * onDelta carries the typing: token sized fragments of the message
   * the agent is composing. Live only, never replayed; the finished
   * message arrives through onEvent and supersedes every fragment
   * before it.
   */
  streamRun(runId: string, handlers: RunStreamHandlers, since = 0): () => void {
    const url = `${this.baseUrl}/api/runs/${runId}/events?since=${since}`;
    // EventSource cannot carry an Authorization header, so a client
    // that authenticates with a bearer token (the TUI, the Mac app)
    // reads the same stream over fetch. This is why the TUI could
    // never follow a run live before.
    if (this.tokens) return this.streamRunWithFetch(url, handlers, since);

    /**
     * EventSource reconnects on its own after a drop, and the server
     * replays from ?since= on every connection, so without this
     * filter a wifi blip showed the whole conversation twice. The
     * seq rides on the SSE id field precisely so replays are
     * recognizable.
     */
    let lastSeq = since;
    const source = new EventSource(url, { withCredentials: true });
    source.addEventListener("run_event", (e) => {
      const message = e as MessageEvent<string>;
      const seq = Number(message.lastEventId);
      if (Number.isFinite(seq) && seq > 0) {
        if (seq <= lastSeq) return;
        lastSeq = seq;
      }
      handlers.onEvent?.(JSON.parse(message.data) as RecordedRunEvent, seq);
    });
    source.addEventListener("run_delta", (e) => {
      handlers.onDelta?.(JSON.parse((e as MessageEvent<string>).data) as AgentDelta);
    });
    source.addEventListener("run_turn", (e) => {
      handlers.onTurn?.((JSON.parse((e as MessageEvent<string>).data) as { state: TurnState }).state);
    });
    source.addEventListener("done", (e) => {
      const message = e as MessageEvent<string>;
      handlers.onDone?.((JSON.parse(message.data) as { status: string }).status);
      source.close();
    });
    return () => source.close();
  }

  /**
   * The SSE stream over plain fetch: same frames, but the request can
   * carry the bearer token. Reconnects after a drop from the last seen
   * seq, which is the same recovery a browser gets from EventSource
   * itself: the server replays persisted events past ?since=, so a
   * deploy or a network blip costs at most the in-flight typing. It
   * used to not reconnect at all, and the TUI spent the rest of the
   * run on its polling fallback with nothing saying so.
   *
   * It keeps trying for as long as the caller wants the stream, with
   * the delay capped, because the outage it most has to survive is a
   * deploy: the agent works on inside its sandbox and the restarted
   * server reattaches to it, so a client that gave up after a handful
   * of seconds would go blind exactly when there was still something
   * to watch. Only a refusal that retrying cannot fix, an expired or
   * rejected token, stops the loop and reaches onError.
   */
  private streamRunWithFetch(url: string, handlers: RunStreamHandlers, since: number): () => void {
    const controller = new AbortController();
    const base = url.replace(/\?since=\d+$/, "");
    let lastSeq = since;
    void (async () => {
      let failures = 0;
      while (!controller.signal.aborted) {
        try {
          const res = await this.send(`${base}?since=${lastSeq}`, { signal: controller.signal });
          if (!res.ok || !res.body) throw new ApiError(res.status, res.statusText);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          const parser = new SseParser();
          /**
           * Whether this connection carried anything. The backoff grows
           * on connections that deliver nothing as well as on ones that
           * fail outright, because a server that accepts and closes at
           * once would otherwise be reconnected to every second for as
           * long as it kept doing it.
           */
          let carried = false;
          while (true) {
            const { value, done } = await reader.read();
            // The server only ends the stream on purpose after a done
            // frame; a bare end is a disconnect, so reconnect and let
            // ?since= deduplicate.
            if (done) break;
            carried = true;
            failures = 0;
            for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
              // A consumer handler that throws must not kill the
              // stream: the frames after it are still wanted.
              try {
                if (frame.event === "run_event") {
                  const seq = Number(frame.id);
                  if (Number.isFinite(seq) && seq > 0) {
                    if (seq <= lastSeq) continue;
                    lastSeq = seq;
                  }
                  handlers.onEvent?.(JSON.parse(frame.data) as RecordedRunEvent, seq);
                } else if (frame.event === "run_delta") {
                  handlers.onDelta?.(JSON.parse(frame.data) as AgentDelta);
                } else if (frame.event === "run_turn") {
                  handlers.onTurn?.((JSON.parse(frame.data) as { state: TurnState }).state);
                } else if (frame.event === "done") {
                  handlers.onDone?.((JSON.parse(frame.data) as { status: string }).status);
                  controller.abort();
                  return;
                }
              } catch (err) {
                handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
              }
            }
          }
          if (!carried) failures += 1;
        } catch (err) {
          if (controller.signal.aborted) return;
          // A credential the server refuses is the one failure another
          // attempt cannot mend, so it ends the stream and is said out
          // loud. Everything else is an outage to wait out.
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            handlers.onError?.(err);
            return;
          }
          failures += 1;
        }
        if (controller.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(1_000 * 2 ** failures, 8_000)));
      }
    })();
    return () => controller.abort();
  }

  /**
   * Streams board changes for a project (card moved, run status changed).
   *
   * Board events live only in memory on the server, so anything emitted
   * while this stream was down (a deploy, a network drop) never arrives.
   * `onReconnect` fires when the stream opens again after a drop, which
   * is the caller's cue to refetch a snapshot and fill the gap.
   */
  streamBoard(projectId: string, onEvent: (event: unknown) => void, onReconnect?: () => void): () => void {
    return this.streamNamedEvents(`${this.baseUrl}/api/board/${projectId}/events`, "board_event", onEvent, onReconnect);
  }

  /**
   * One swarm's changes: a node moved, a landing went in, the swarm
   * finished.
   *
   * Scoped to the swarm server side, so a busy card board on the same
   * project does not wake a terminal watching one swarm. The frames
   * carry only the wake; whatever is watching refetches the tree,
   * which is also why a dropped event costs nothing.
   */
  streamSwarm(swarmId: string, onEvent: (event: unknown) => void, onReconnect?: () => void): () => void {
    return this.streamNamedEvents(`${this.baseUrl}/api/swarms/${swarmId}/events`, "swarm_event", onEvent, onReconnect);
  }

  /**
   * One named SSE event, from whichever transport this client has.
   *
   * Both streams above are the same machinery over a different URL and
   * a different event name, and the interesting half of it is the
   * fetch transport: EventSource cannot attach a bearer token and does
   * not exist in Node at all, so a terminal client reads the stream
   * over fetch and reconnects itself with a backoff. Written once,
   * because a second copy of that loop is a second place for the
   * backoff and the abort handling to drift.
   */
  private streamNamedEvents(
    url: string,
    eventName: string,
    onEvent: (event: unknown) => void,
    onReconnect?: () => void,
  ): () => void {
    // EventSource cannot attach a bearer token and is absent in Node.
    if (this.tokens || typeof EventSource === "undefined") {
      const controller = new AbortController();
      let retry: ReturnType<typeof setTimeout> | undefined;
      let release: (() => void) | undefined;
      void (async () => {
        let opened = false;
        let failures = 0;
        while (!controller.signal.aborted) {
          try {
            const response = await this.send(url, { signal: controller.signal });
            if (!response.ok || !response.body) throw new ApiError(response.status, response.statusText);
            if (controller.signal.aborted) return;
            if (opened) onReconnect?.();
            opened = true;
            const reader = response.body.getReader();
            const parser = new SseParser();
            const decoder = new TextDecoder();
            try {
              while (!controller.signal.aborted) {
                const { value, done } = await reader.read();
                if (done) break;
                failures = 0;
                for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
                  if (frame.event !== eventName) continue;
                  try {
                    onEvent(JSON.parse(frame.data));
                  } catch {
                    /* A malformed frame must not end the stream. */
                  }
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }
          } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return;
          }
          if (controller.signal.aborted) return;
          failures += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
            retry = setTimeout(resolve, Math.min(1000 * 2 ** (failures - 1), 8000));
          });
        }
      })();
      return () => {
        controller.abort();
        clearTimeout(retry);
        release?.();
      };
    }
    const source = new EventSource(url, { withCredentials: !this.tokens });
    let opened = false;
    source.onopen = () => {
      if (opened) onReconnect?.();
      opened = true;
    };
    source.addEventListener(eventName, (e) => onEvent(JSON.parse((e as MessageEvent<string>).data)));
    return () => source.close();
  }
}
