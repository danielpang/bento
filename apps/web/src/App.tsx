import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  BentoClient,
  type AgentProfile,
  type Feature,
  type FeatureSpend,
  type ProjectUsage,
  type ProjectSession,
  type Stage,
} from "@bento/api-client";
import { installModelCatalog, type AgentEvent } from "@bento/core";
import { useSession, useListOrganizations, signOut } from "./auth-client.js";
import { teamDisplayName } from "./team-name.js";
import { createRequestGate } from "./latest-request.js";
import { buildWatch } from "./build-watch.js";
import { Board, matchesQuery, neighbourCardId, type CardPulse } from "./components/Board.js";
import { BoardSearch } from "./components/BoardSearch.js";
import { BottomBar } from "./components/BottomBar.js";
import { BrandLockup } from "./components/BrandLockup.js";
import {
  BoardSkeleton,
  CenteredPanelSkeleton,
  PageSkeleton,
  SessionsListSkeleton,
  SessionPageSkeleton,
  SettingsPageSkeleton,
  Skeleton,
  AnalyticsPageSkeleton,
  ArtifactsGridSkeleton,
  SwarmPageSkeleton,
} from "./components/Skeleton.js";
import { useGitHubOutcome } from "./components/GitHubIdentity.js";
import { SignOutButton } from "./components/IconButtons.js";
import { GearMark } from "./components/GearMark.js";
import { CHANGELOG_URL } from "./changelog.js";
import { FlagsProvider, useBetaTesters, useSwarmFlag } from "./beta.js";
import { isTypingTarget } from "./keyboard-shortcuts.js";
import { SwarmSubscribe, SwarmUnavailable, SwarmWaitlist, type WaitlistState } from "./components/SwarmGatePage.js";
import { signInCallbackURL, takeWaitlistIntent } from "./swarm/waitlist-intent.js";
import { BoardModeToggle } from "./components/BoardModeToggle.js";
import { swarmGate, useSwarmPlan } from "./swarm/plan.js";
import { isSwarmEvent } from "./swarm/events.js";
import {
  boardHref,
  browserStorage,
  readBoardMode,
  rememberBoardMode,
  type BoardMode,
} from "./swarm/view-state.js";
import { NavMenu, ConfigureMenu, type NavAction } from "./components/NavMenu.js";
import { CommandMenu } from "./components/CommandMenu.js";
import { OutOfCompute } from "./components/OutOfCompute.js";
import { LowDiskSpace } from "./components/LowDiskSpace.js";
import { SignIn } from "./components/SignIn.js";
import { NewProjectDialog, PromptDialog } from "./components/PromptDialog.js";
import { ProjectPicker } from "./components/ProjectPicker.js";
import { useToast } from "./components/Toasts.js";
import { MASCOTS_REENABLE_NOTE } from "./board-mascots.js";
import { identifyUser, resetUser, sessionIdentityChange } from "./posthog.js";
import { desktop } from "./desktop.js";
import { readProjectSelection, rememberProjectSelection } from "./project-selection.js";
import { loadBoardPipeline } from "./board-shape.js";
import { ONBOARDING_STEPS, type OnboardingStep } from "./components/OnboardingWalkthrough.js";
import { REPOSITORY_SETUP_ACTION, REPOSITORY_SETUP_MESSAGE } from "./repository-setup.js";
import { parseArtifactsRoute, workspaceScreen } from "./artifacts-routes.js";

/*
 * Everything below is lazy. The board, the sign-in form and the small dialogs
 * stay eager. Named exports are mapped to the default shape lazy expects.
 */
const AcceptInvitation = lazy(() => import("./components/AcceptInvitation.js").then((m) => ({ default: m.AcceptInvitation })));
const AgentsPanel = lazy(() => import("./components/AgentsPanel.js").then((m) => ({ default: m.AgentsPanel })));
const ChangelogPage = lazy(() => import("./components/ChangelogPage.js").then((m) => ({ default: m.ChangelogPage })));
const ContactDialog = lazy(() => import("./components/ContactDialog.js").then((m) => ({ default: m.ContactDialog })));
const CreateTeam = lazy(() => import("./components/CreateTeam.js").then((m) => ({ default: m.CreateTeam })));
const OnboardingIntro = lazy(() => import("./components/OnboardingIntro.js").then((m) => ({ default: m.OnboardingIntro })));
const OnboardingWalkthrough = lazy(() => import("./components/OnboardingWalkthrough.js").then((m) => ({ default: m.OnboardingWalkthrough })));
const DeviceApproval = lazy(() => import("./components/DeviceApproval.js").then((m) => ({ default: m.DeviceApproval })));
const McpAuthorize = lazy(() => import("./components/McpAuthorize.js").then((m) => ({ default: m.McpAuthorize })));
const FeatureDrawer = lazy(() => import("./components/FeatureDrawer.js").then((m) => ({ default: m.FeatureDrawer })));
const RepositoriesPanel = lazy(() => import("./components/RepositoriesPanel.js").then((m) => ({ default: m.RepositoriesPanel })));
const ResetPassword = lazy(() => import("./components/ResetPassword.js").then((m) => ({ default: m.ResetPassword })));
const ArtifactPage = lazy(() => import("./components/ArtifactViewer.js").then((m) => ({ default: m.ArtifactPage })));
const SessionPage = lazy(() => import("./components/SessionPage.js").then((m) => ({ default: m.SessionPage })));
const NewCardComposer = lazy(() => import("./components/NewCardComposer.js").then((m) => ({ default: m.NewCardComposer })));
const SessionComposer = lazy(() => import("./components/SessionComposer.js").then((m) => ({ default: m.SessionComposer })));
const SessionsPage = lazy(() => import("./components/SessionsPage.js").then((m) => ({ default: m.SessionsPage })));
const ArtifactsPage = lazy(() => import("./components/ArtifactsPage.js").then((m) => ({ default: m.ArtifactsPage })));
const SettingsPage = lazy(() => import("./components/SettingsPage.js").then((m) => ({ default: m.SettingsPage })));
const AnalyticsPage = lazy(() => import("./components/AnalyticsPage.js").then((m) => ({ default: m.AnalyticsPage })));
const StageConfig = lazy(() => import("./components/StageConfig.js").then((m) => ({ default: m.StageConfig })));
/* The swarm board stays out of the bundle until somebody picks Swarms. */
const SwarmBoard = lazy(() => import("./components/SwarmBoard.js").then((m) => ({ default: m.SwarmBoard })));

/** What a route shows while its code arrives, shaped like the page. */
function RouteFallback() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/settings") return <SettingsPageSkeleton />;
  if (path === "/device" || path === "/accept-invitation" || path === "/reset-password" || path === "/connect-mcp") {
    return <CenteredPanelSkeleton />;
  }
  if (path.startsWith("/session/")) return <SessionPageSkeleton />;
  if (path.startsWith("/artifact/")) return <PageSkeleton />;
  if (path === "/sessions") {
    return (
      <div className="app" aria-busy="true">
        <header className="topbar">
          <BrandLockup />
          <span className="topbar-spacer" />
        </header>
        <SessionsListSkeleton framed />
      </div>
    );
  }
  if (path === "/artifacts" || path.startsWith("/artifacts/")) {
    return (
      <div className="app" aria-busy="true">
        <header className="topbar">
          <BrandLockup />
          <span className="topbar-spacer" />
        </header>
        <ArtifactsGridSkeleton framed />
      </div>
    );
  }
  if (path === "/analytics" || path === "/spend") {
    return (
      <div className="app" aria-busy="true">
        <header className="topbar">
          <BrandLockup />
          <span className="topbar-spacer" />
        </header>
        <AnalyticsPageSkeleton />
      </div>
    );
  }
  if (path === "/changelog") return <PageSkeleton />;
  return (
    <div className="app" aria-busy="true">
      <header className="topbar workspace-nav">
        <div className="workspace-identity">
          <BrandLockup />
          <div className="workspace-project" aria-hidden="true"><Skeleton className="skeleton-picker" /></div>
        </div>
        <span className="topbar-spacer" />
      </header>
      <div className="workspace-toolbar" aria-hidden="true">
        <div className="topbar-nav"><Skeleton width="18rem" height={20} /></div>
        <Skeleton className="nav-menu-trigger" width={32} height={32} />
        <span className="topbar-spacer" />
        <div className="workspace-tools">
          <Skeleton className="skeleton-search" />
          <Skeleton className="skeleton-btn" />
        </div>
      </div>
      <BoardSkeleton projectId={readProjectSelection(Boolean(desktop))} />
    </div>
  );
}


const client = new BentoClient({
  baseUrl: window.location.origin,
  onBuild: buildWatch.note,
});

export function App() {
  const { data: session, isPending } = useSession();
  const previousUserId = useRef<string | null>(null);
  // Bumped when the server's model list replaces the bundled snapshot, so an
  // open picker re-renders.
  const [catalogEpoch, setCatalogEpoch] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void client.getModelCatalog().then((catalog) => {
      if (cancelled || !installModelCatalog(catalog)) return;
      setCatalogEpoch((epoch) => epoch + 1);
    }).catch(() => {
      // The bundled snapshot still answers, so a failed refresh is not shown.
    });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (isPending) return;
    const change = sessionIdentityChange(previousUserId.current, session?.user ?? null);
    if (change.type === "identify") {
      identifyUser(change.user.id, { email: change.user.email, name: change.user.name });
      previousUserId.current = change.user.id;
    } else if (change.type === "reset") {
      resetUser();
      previousUserId.current = null;
    }
  }, [isPending, session]);
  return (
    <FlagsProvider client={client} userId={session?.user.id}>
      <Suspense fallback={<RouteFallback />}>
        <Route catalogEpoch={catalogEpoch} />
      </Suspense>
    </FlagsProvider>
  );
}

function Route({ catalogEpoch }: { catalogEpoch: number }) {
  void catalogEpoch;
  if (window.location.pathname === "/device") return <DeviceApproval />;
  if (window.location.pathname === "/connect-mcp") return <McpAuthorize client={client} />;
  if (window.location.pathname === "/accept-invitation") return <AcceptInvitation />;
  // Membership and billing are pages, not drawers.
  if (window.location.pathname === "/settings") return <SettingsPage client={client} />;
  // Ahead of the session check on purpose: a shared release link must open
  // without a sign-in.
  if (window.location.pathname === "/changelog") return <ChangelogPage client={client} />;
  if (window.location.pathname === "/reset-password") return <ResetPassword />;
  const session = window.location.pathname.match(/^\/session\/([0-9a-f-]{36})$/);
  if (session) return <SessionPage client={client} featureId={session[1]!} />;
  const artifact = window.location.pathname.match(/^\/artifact\/([0-9a-f-]{36})$/);
  if (artifact) return <ArtifactPage client={client} artifactId={artifact[1]!} />;
  return <Console />;
}

function Console() {
  const { data: session, isPending } = useSession();
  const [mode, setMode] = useState<"local" | "multi" | "unreachable">("local");
  const [social, setSocial] = useState<{ github: boolean; google: boolean } | undefined>(undefined);
  const [checkedMode, setCheckedMode] = useState(false);
  const [retry, setRetry] = useState(0);
  /**
   * Whether the session has ever resolved. Blanking on every refetch would
   * unmount the sign-in form and lose its "confirm your email" step.
   */
  const [sessionSettled, setSessionSettled] = useState(false);

  useEffect(() => {
    if (!isPending) setSessionSettled(true);
  }, [isPending]);

  // Installing the App and connecting GitHub both return here with the
  // outcome in the address.
  useGitHubOutcome();

  useEffect(() => {
    // A dead server is not multi mode: do not show a sign-in form that cannot
    // work.
    void client
      .health()
      .then((h) => {
        setMode(h.mode === "multi" ? "multi" : "local");
        setSocial(h.social);
      })
      .catch(() => setMode("unreachable"))
      .finally(() => setCheckedMode(true));
  }, [retry]);

  if (!checkedMode || (isPending && !sessionSettled)) return <PageSkeleton />;
  if (mode === "unreachable") {
    return (
      <div className="center">
        <div className="unreachable">
          <p>Cannot reach the Bento server.</p>
          <p className="muted">Check that it is running, then try again.</p>
          <button className="btn btn-primary" onClick={() => { setCheckedMode(false); setRetry((n) => n + 1); }}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (mode === "multi" && !session) return <SignIn social={social} callbackURL={signInCallbackURL()} />;
  if (mode === "multi" && session) {
    return <FirstTeamGate userName={session.user.name ?? ""} />;
  }
  return <BoardScreen showSignOut={false} mode="local" />;
}

/**
 * An account with no organization names a team first. "created"
 * short-circuits the hook, whose cache does not refresh by itself.
 */
function FirstTeamGate({ userName }: { userName: string }) {
  const { data: organizations, isPending, error } = useListOrganizations();
  const [created, setCreated] = useState(false);
  if (isPending && !created) return <PageSkeleton />;
  /** A failed lookup is not an account without a team. */
  if (!created && error) {
    return (
      <div className="center">
        <div className="unreachable">
          <p>Could not load your teams.</p>
          <p className="muted">Check the connection, then try again.</p>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (!created && Array.isArray(organizations) && organizations.length === 0) {
    return <FirstTeam userName={userName} onCreated={() => setCreated(true)} />;
  }
  return <BoardScreen showSignOut mode="multi" />;
}

interface PendingInvitation {
  id: string;
  organizationName: string;
}

/**
 * A pending invitation is offered before "name your team". An offer, not a
 * redirect, so a broken invitation cannot block creating a team.
 */
function FirstTeam({ userName, onCreated }: { userName: string; onCreated: () => void }) {
  const [invites, setInvites] = useState<PendingInvitation[] | null>(null);
  /** A failed lookup is not "no invitations". */
  const [lookupFailed, setLookupFailed] = useState(false);
  const [createInstead, setCreateInstead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // Warm the CreateTeam chunk while the invitations load.
    void import("./components/CreateTeam.js").catch(() => undefined);
    setLookupFailed(false);
    void fetch("/api/team/invitations", { credentials: "include" })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setLookupFailed(true);
          return;
        }
        const rows = (await res.json()) as PendingInvitation[];
        if (!cancelled) setInvites(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!cancelled) setLookupFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);
  if (createInstead || (invites !== null && invites.length === 0)) {
    return <CreateTeam userName={userName} onCreated={onCreated} />;
  }
  /* A failed lookup says so and still lets the person create a team. */
  if (lookupFailed) {
    return (
      <div className="center">
        <div className="card-panel card-panel-centered">
          <div className="auth-head">
            <BrandLockup size="lg" />
            <h1>Join a team</h1>
          </div>
          <p className="error">Could not check whether a team is waiting for you.</p>
          <p className="muted">
            If you were invited, try again rather than creating a team: a team you create is a
            separate, empty one.
          </p>
          <div className="actions actions-centered">
            <button className="btn btn-primary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
            <button className="btn" onClick={() => setCreateInstead(true)}>
              Create a team anyway
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (invites === null) return <CenteredPanelSkeleton />;
  return (
    <div className="center">
      <div className="card-panel card-panel-centered">
        <div className="auth-head">
          <BrandLockup size="lg" />
          <h1>You are invited</h1>
        </div>
        {invites.map((invite) => (
          <a
            key={invite.id}
            className="btn btn-primary"
            href={`/accept-invitation?id=${encodeURIComponent(invite.id)}`}
          >
            Join {teamDisplayName(invite.organizationName)}
          </a>
        ))}
        <button className="btn" onClick={() => setCreateInstead(true)}>
          Create a new team instead
        </button>
      </div>
    </div>
  );
}

function BoardScreen({ showSignOut, mode }: { showSignOut: boolean; mode: "local" | "multi" }) {
  const beta = useBetaTesters();
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [focusedReview, setFocusedReview] = useState(false);
  const [chatHost, setChatHost] = useState<HTMLDivElement | null>(null);
  const [wideReview, setWideReview] = useState(() => window.matchMedia("(min-width: 1280px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1280px)");
    const update = () => setWideReview(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  // Sessions and analytics are tabs of the board in the same chrome.
  // Navigation is full page loads, so the address is read once at render.
  // Trailing slashes are tolerated.
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const screen = workspaceScreen(path);
  const artifactsRoute = parseArtifactsRoute(path);
  const artifactsCardId = artifactsRoute && "cardId" in artifactsRoute ? artifactsRoute.cardId : null;
  const archivedSessionsPage = screen === "sessions" && new URLSearchParams(window.location.search).get("archived") === "true";
  const workScreen = screen === "board" || (beta && screen === "sessions" && !archivedSessionsPage);
  const [sessions, setSessions] = useState<ProjectSession[]>([]);
  const [archivedSessionCount, setArchivedSessionCount] = useState(0);
  /** Null until the list has answered. An empty array means no projects. */
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(null);
  // Desktop windows remember their own board; new windows start with the last
  // used project. The list effect re-checks the stored id against the
  // projects this tenant can see.
  const [projectId, setProjectId] = useState<string | null>(() => readProjectSelection(Boolean(desktop)));
  /** Pipeline or Swarms. Remembered per browser and written into the address. */
  const swarmStorage = useMemo(() => browserStorage(), []);
  const [boardMode, setBoardMode] = useState<BoardMode>(() =>
    readBoardMode(window.location.search, swarmStorage),
  );
  const { access: swarmAccess, surfaces: swarmSurfaces } = useSwarmPlan(mode);
  const swarmFlag = useSwarmFlag();
  /** Behind the tab: a subscription, then the hosted waitlist. */
  const swarmGateState = swarmGate(swarmAccess, swarmFlag.state);
  const swarming = boardMode === "swarms" && screen === "board";
  const [waitlistRequest, setWaitlist] = useState<WaitlistState>("idle");
  const waitlist: WaitlistState = waitlistRequest === "idle" && swarmFlag.joined ? "already" : waitlistRequest;
  const joinWaitlist = useCallback(() => {
    setWaitlist("sending");
    client.joinSwarmWaitlist().then(
      ({ alreadyJoined }) => setWaitlist(alreadyJoined ? "already" : "joined"),
      () => setWaitlist("failed"),
    );
  }, []);
  /*
   * Arrived from the landing page's Join waitlist button. Kept until the gate
   * answers "waitlisted", so the person is joined then.
   */
  const waitlistIntent = useRef(false);
  useEffect(() => {
    if (swarmGateState === "loading" || swarmGateState === "unavailable" || swarmGateState === "subscribe") return;
    if (waitlistIntent.current || !takeWaitlistIntent()) return;
    waitlistIntent.current = true;
    setBoardMode("swarms");
    rememberBoardMode(swarmStorage, "swarms");
    window.history.replaceState(null, "", boardHref(window.location.pathname, window.location.search, { mode: "swarms" }));
    if (swarmGateState === "waitlist") joinWaitlist();
  }, [swarmGateState, swarmStorage, joinWaitlist]);

  const [stages, setStages] = useState<Stage[]>([]);
  const [pipelineId, setPipelineId] = useState<string | null>(null);
  const [features, setFeatures] = useState<Feature[]>([]);
  /**
   * Which project's board has arrived. Undefined: in flight. Null: no
   * project. Not the same as stages.length === 0.
   */
  const [loadedFor, setLoadedFor] = useState<string | null | undefined>(undefined);
  const refreshSeq = useRef(0);
  const projectsHeld = useRef(projects);
  projectsHeld.current = projects;
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [runStatus, setRunStatus] = useState<Record<string, string | undefined>>({});
  const [runTicks, setRunTicks] = useState<Record<string, number>>({});
  const [lastOutput, setLastOutput] = useState<Record<string, string | undefined>>({});
  const [pulses, setPulses] = useState<Record<string, CardPulse | undefined>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** The new session composer on the Sessions tab. Exclusive with a selected card. */
  const [composingSession, setComposingSession] = useState(false);
  const sessionsList = beta && screen === "sessions" && !archivedSessionsPage;
  const startNew = () => {
    if (sessionsList) {
      setSelectedId(null);
      setComposingSession(true);
    } else {
      setDialog("feature");
    }
  };
  useEffect(() => {
    if (selectedId !== null) setComposingSession(false);
  }, [selectedId]);
  useEffect(() => {
    setComposingSession(false);
  }, [projectId]);
  const [panel, setPanel] = useState<"none" | "pipeline" | "repos" | "agents">("none");
  /** How the Agents panel should open. Cleared when the panel closes. */
  const [agentsIntent, setAgentsIntent] = useState<{ editId?: string; new?: boolean } | null>(null);
  const [dialog, setDialog] = useState<"none" | "feature" | "project">("none");
  /** The board's search. Deliberately not persisted or put in the address. */
  const [query, setQuery] = useState("");
  // The keys Settings lists (keyboard-shortcuts.ts). N and / work for
  // everyone; the command menu is beta. sessionsList is a dependency because
  // N starts a session there and a card on the board.
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat) return;
      if (document.querySelector('[role="dialog"]:not(.feature-drawer), [role="menu"]')) return;
      if (isTypingTarget(event.target)) return;
      if (beta && !event.metaKey && ((event.ctrlKey && event.key === "p") || (!event.ctrlKey && (event.key === ":" || event.key === "?")))) {
        event.preventDefault();
        setCommandsOpen(true);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || !workScreen) return;
      if (event.key.toLowerCase() === "n" && projectId && loadedFor === projectId) {
        event.preventDefault(); startNew();
      } else if (event.key === "/") {
        event.preventDefault(); document.querySelector<HTMLInputElement>(".search-input")?.focus();
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [beta, workScreen, sessionsList, projectId, loadedFor]);
  const [contactOpen, setContactOpen] = useState(false);
  const [usage, setUsage] = useState<ProjectUsage | null>(null);
  const spendByFeature = useMemo(() => {
    const map: Record<string, FeatureSpend> = {};
    for (const row of usage?.byFeature ?? []) map[row.featureId] = row;
    return map;
  }, [usage]);
  const [loadError, setLoadError] = useState("");
  /** Null until this project's repositories have been read. Zero warns. */
  const [repoCount, setRepoCount] = useState<number | null>(null);
  /** The project the current count belongs to. */
  const repoCountFor = useRef<string | null>(null);
  /** Whether to open the walkthrough. Starts closed; a failed read keeps it so. */
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  /** Kept for the tab: the GitHub step leaves with a full page load. */
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep>(() => {
    try {
      const saved = sessionStorage.getItem("bento.onboarding-step");
      return ONBOARDING_STEPS.find((id) => id === saved) ?? "repository";
    } catch {
      return "repository";
    }
  });
  /** Whether Agents or Pipeline was opened from the walkthrough. Kept for the tab. */
  const [onboardingReviewed, setOnboardingReviewed] = useState<{ agents: boolean; pipeline: boolean }>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem("bento.onboarding-reviewed") ?? "{}") as Record<string, unknown>;
      return { agents: saved.agents === true, pipeline: saved.pipeline === true };
    } catch {
      return { agents: false, pipeline: false };
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem("bento.onboarding-reviewed", JSON.stringify(onboardingReviewed));
    } catch {
    }
  }, [onboardingReviewed]);
  /**
   * The intro, once per browser, for an account with no projects. "started"
   * keeps it behind the walkthrough until that closes.
   */
  const [intro, setIntro] = useState<"waiting" | "started" | "played">(() => {
    try {
      return localStorage.getItem("bento.onboarding-intro") === "played" ? "played" : "waiting";
    } catch {
      return "waiting";
    }
  });
  const introPlayed = useCallback(() => {
    setIntro("played");
    try {
      localStorage.setItem("bento.onboarding-intro", "played");
    } catch {
      // Without storage it shows again next time.
    }
  }, []);
  useEffect(() => {
    if (intro !== "started") return;
    if (onboardingOpen && panel === "none" && dialog === "none" && !contactOpen) return;
    introPlayed();
  }, [intro, onboardingOpen, panel, dialog, contactOpen, introPlayed]);
  useEffect(() => {
    try {
      sessionStorage.setItem("bento.onboarding-step", onboardingStep);
    } catch {
      // Private browsing can refuse storage.
    }
  }, [onboardingStep]);
  const toast = useToast();
  /** Whether the mascots show. Starts hidden; a failed read keeps them so. */
  const [mascots, setMascots] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void client
      .getMascots()
      .then((row) => {
        if (!cancelled) setMascots(row.show);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const dismissMascots = useCallback(() => {
    setMascots(false);
    void client
      .setMascots(false)
      .then(() => toast.note(MASCOTS_REENABLE_NOTE))
      .catch((err: unknown) => {
        setMascots(true);
        toast.fail(err);
      });
  }, [toast]);
  /** Where focus goes after a delete. Held until the refetch drops the row. */
  const [focusAfterDelete, setFocusAfterDelete] = useState<{ deletedId: string; cardId: string | null } | null>(null);
  /** The selection as a ref, so opening a card does not re-subscribe the stream. */
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  /**
   * The card this tab is deleting. Its event beats the DELETE response, and
   * must not read as somebody else's delete.
   */
  const deletingRef = useRef<string | null>(null);
  const usageGate = useRef(createRequestGate());
  const usageProjectRef = useRef<string | null>(null);

  /** Agents are not scoped to a project, so they load independently. */
  const refresh = useCallback(async () => {
    // A failed load must not look like an empty board.
    const seq = ++refreshSeq.current;
    const forProject = projectId;
    try {
      const profileRows = await client.listProfiles();
      if (seq !== refreshSeq.current) return;
      setProfiles(profileRows);
      if (!forProject) {
        setStages([]);
        setFeatures([]);
        setLoadedFor(null);
        return;
      }
      if (screen === "artifacts" || archivedSessionsPage) {
        setLoadedFor(forProject);
        if (projectsHeld.current !== null) setLoadError("");
        return;
      }
      const [pipeline, featureRows, snapshot, conversations] = await Promise.all([
        loadBoardPipeline(client, forProject),
        client.listFeatures(forProject),
        // Run status is seeded from the snapshot, not only from live events:
        // a run that started before this page opened never emits into a fresh
        // stream.
        client.getBoardSnapshot(forProject),
        beta && screen === "sessions" ? client.listSessions(forProject) : Promise.resolve(null),
      ]);
      if (seq !== refreshSeq.current) return;
      setStages(pipeline.stages);
      setPipelineId(pipeline.id);
      setFeatures(screen === "sessions" ? featureRows.filter((feature) => !feature.archivedAt) : featureRows);
      setSessions(conversations?.sessions ?? []);
      setArchivedSessionCount(conversations?.archivedCount ?? 0);
      setRunStatus(snapshot.statuses);
      setLastOutput(snapshot.outputs);
      setLoadedFor(forProject);
      // A listProjects failure leaves `projects` null, and clearing the error
      // would hide it under an endless skeleton.
      if (projectsHeld.current !== null) setLoadError("");
    } catch (err) {
      if (seq !== refreshSeq.current) return;
      // Mark this project attempted so the skeleton does not spin under the
      // failure banner.
      setLoadedFor(forProject);
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [projectId, beta, screen, archivedSessionsPage]);

  const loadProjectList = useCallback(() => {
    const wantedFeature = new URLSearchParams(window.location.search).get("feature");
    void client
      .listProjects()
      .then(async (rows) => {
        setProjects(rows);
        // The selection is rebuilt: after an organization switch the stored
        // project may belong to a tenant this session cannot see.
        setProjectId((current) =>
          current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? null),
        );
        if (wantedFeature) {
          setSelectedId(wantedFeature);
          try {
            const feature = await client.getFeature(wantedFeature);
            if (rows.some((row) => row.id === feature.projectId)) {
              setProjectId(feature.projectId);
            }
          } catch {
            setSelectedId(null);
          }
        }
        setLoadError("");
      })
      .catch((err: unknown) => setLoadError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    loadProjectList();
  }, [loadProjectList]);

  useEffect(() => {
    void client
      .getOnboarding()
      .then((row) => setOnboardingOpen(row.walkthrough))
      .catch(() => setOnboardingOpen(false));
  }, []);


  useEffect(() => {
    if (!projectId) {
      repoCountFor.current = null;
      setRepoCount(null);
      return;
    }
    let cancelled = false;
    // Only a different project forgets the count, so opening a panel does not
    // drop the warning.
    if (repoCountFor.current !== projectId) {
      repoCountFor.current = projectId;
      setRepoCount(null);
    }
    void client
      .listRepositories(projectId)
      .then((rows) => {
        if (!cancelled && repoCountFor.current === projectId) setRepoCount(rows.length);
      })
      .catch(() => {
        // Keep the last count on a failed read: it must neither claim there
        // are no repositories nor drop a warning already shown. The start
        // routes still refuse.
      });
    return () => {
      cancelled = true;
    };
    // Refetched when the Repositories panel closes. The old count stays up
    // meanwhile.
  }, [projectId, panel]);

  useEffect(() => {
    if (panel !== "agents") setAgentsIntent(null);
  }, [panel]);

  useEffect(() => {
    if (projects === null || (projectId && !projects.some(project => project.id === projectId))) return;
    rememberProjectSelection(projectId, Boolean(desktop));
  }, [projectId, projects]);

  useEffect(() => {
    if (!desktop) return;
    const name = projects?.find(project => project.id === projectId)?.name;
    const section =
      screen === "sessions" ? "Sessions" : screen === "analytics" ? "Analytics" : screen === "artifacts" ? "Artifacts" : null;
    document.title = [name, section, "Bento"].filter(Boolean).join(" | ");
    return () => { document.title = "Bento"; };
  }, [projectId, projects, screen]);

  useEffect(() => {
    // Drop the previous project's cards at once. The skeleton covers the gap.
    setStages([]);
    setFeatures([]);
    setRunStatus({});
    setLastOutput({});
    setPulses({});
    void refresh();
  }, [refresh]);

  // Spend is shown, never enforced: it is whatever the agent CLI printed.
  // Only the newest fetch may write, or a slower older reply overwrites a
  // newer figure.
  useEffect(() => {
    const gate = usageGate.current;
    if (!projectId) {
      gate.next();
      usageProjectRef.current = null;
      setUsage(null);
      return;
    }
    if (usageProjectRef.current !== projectId) {
      usageProjectRef.current = projectId;
      setUsage(null);
    }
    const seq = gate.next();
    void client
      .getUsage(projectId)
      .then((next) => {
        if (!gate.isCurrent(seq)) return;
        setUsage(next);
      })
      .catch(() => {
        if (!gate.isCurrent(seq)) return;
        // Keep the last known figures on a failed fetch.
      });
  }, [projectId, features]);

  // Status lands optimistically, and the refetch is coalesced. Legacy
  // Sessions owns its own stream and must not subscribe here.
  useEffect(() => {
    if (!projectId || !workScreen) return;
    let timer: number | null = null;
    const stop = client.streamBoard(
      projectId,
      (event) => {
        const e = event as { featureId?: string; status?: string; type?: string; text?: string };
        /*
         * Swarm events share the channel. Refreshing on them refetched the
         * board several times a second.
         */
        if (isSwarmEvent(event)) return;
        if (e.type === "run_updated" && e.featureId && e.status) {
          setRunStatus((prev) => ({ ...prev, [e.featureId!]: e.status }));
          // The drawer refetches its runs on this tick, so a run started
          // elsewhere shows up without reopening.
          setRunTicks((prev) => ({ ...prev, [e.featureId!]: (prev[e.featureId!] ?? 0) + 1 }));
        }
        /*
         * A removal. Only a viewer with that card open is told, and only when
         * somebody else deleted it.
         */
        if (e.type === "feature_deleted" && e.featureId && deletingRef.current !== e.featureId) {
          if (selectedIdRef.current === e.featureId) {
            setSelectedId(null);
            toast.note("The card you had open was deleted.");
          }
        }
        // What the agent last said, shown on the card face.
        if (e.type === "run_output" && e.featureId && e.text) {
          setLastOutput((prev) => ({ ...prev, [e.featureId!]: e.text }));
          return;
        }
        timer ??= window.setTimeout(() => {
          timer = null;
          void refresh();
        }, 250);
      },
      // Board events are not persisted, so a reconnect resyncs from the
      // snapshot.
      () => void refresh(),
    );
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [projectId, workScreen, refresh, toast]);

  /** Focus moves to the card that took the deleted one's place, or to the lane. */
  useEffect(() => {
    if (!focusAfterDelete) return;
    if (features.some((f) => f.id === focusAfterDelete.deletedId)) return;
    const target = focusAfterDelete.cardId
      ? document.querySelector<HTMLElement>(`[data-feature="${focusAfterDelete.cardId}"]`)
      : document.querySelector<HTMLElement>(".lane-cta");
    target?.focus();
    setFocusAfterDelete(null);
  }, [features, focusAfterDelete]);

  const recordEvent = useCallback((featureId: string, event: AgentEvent) => {
    const kind = event.type === "result" && !event.ok ? "result-failed" : event.type;
    setPulses((prev) => {
      const ticks = [...(prev[featureId]?.ticks ?? []), kind].slice(-40);
      return { ...prev, [featureId]: { ticks } };
    });
  }, []);

  const selected = useMemo(() => features.find((f) => f.id === selectedId) ?? null, [features, selectedId]);
  const newestSessionRun = sessions[0]?.latestRun;
  const recentSessionProfile =
    newestSessionRun?.agentCli && newestSessionRun.agentModel
      ? { cli: newestSessionRun.agentCli, model: newestSessionRun.agentModel }
      : profiles.find((p) => p.id === newestSessionRun?.agentProfileId);

  /** Claimed before the request, and released if the delete was refused. */
  const handleDeleting = useCallback((featureId: string | null) => {
    deletingRef.current = featureId;
  }, []);

  /** The neighbour is read from the board before the refetch drops the row. */
  const handleDeleted = useCallback(
    (featureId: string) => {
      const visible = query.trim() ? features.filter((f) => matchesQuery(f, query)) : features;
      setFocusAfterDelete({ deletedId: featureId, cardId: neighbourCardId(visible, stages, featureId) });
      setSelectedId(null);
      void refresh();
    },
    [features, query, stages, refresh],
  );

  /** Names the missing setup step and offers the panel that fixes it. */
  const setupNeeded = useMemo(() => {
    if (repoCount === 0) {
      return {
        message: REPOSITORY_SETUP_MESSAGE,
        action: REPOSITORY_SETUP_ACTION,
        panel: "repos" as const,
      };
    }
    if (stages.length === 0) return null;
    if (profiles.length === 0) {
      return {
        message: "No coding agents yet. Pair a tool with a model before a stage can run.",
        action: "Add an agent",
        panel: "agents" as const,
      };
    }
    if (!stages.some((stage) => stage.defaultAgentProfileId)) {
      return {
        message: "No stage has an agent, so nothing starts on its own.",
        action: "Assign agents",
        panel: "pipeline" as const,
      };
    }
    return null;
  }, [profiles, stages, repoCount]);

  /** Both fields in one dialog, so cancelling the second does not discard the first. */
  async function addProject(
    name: string,
    repositories: { localPath?: string; githubRepoId?: string; repoUrl?: string; name?: string; defaultBranch?: string }[],
  ) {
    const created = await client.createProject({ name, repositories });
    const rows = await client.listProjects();
    setProjects(rows);
    setProjectId(created.id);
  }

  const dialogs = (
    <>
      {beta && commandsOpen && <CommandMenu onClose={() => setCommandsOpen(false)} commands={[
        ...(projectId && loadedFor === projectId ? [{ id: "new", label: sessionsList ? "Start a session" : "Create a card", hint: "n", run: startNew }] : []),
        { id: "board", label: "Go to board", run: () => { window.location.href = "/"; } },
        { id: "sessions", label: "Go to sessions", run: () => { window.location.href = "/sessions"; } },
        { id: "agents", label: "Configure agents", run: () => setPanel("agents") },
        ...(projectId ? [
          { id: "pipeline", label: "Configure pipeline", run: () => setPanel("pipeline") },
          { id: "repos", label: "Configure repositories", run: () => setPanel("repos") },
        ] : []),
        ...features.map((feature) => ({ id: feature.id, label: feature.title, hint: "Card", run: () => {
          if (workScreen) { setQuery(""); setSelectedId(feature.id); }
          else window.location.href = `/?feature=${encodeURIComponent(feature.id)}`;
        } })),
      ]} />}
      {dialog === "feature" && projectId && (
        <Suspense fallback={null}>
          <NewCardComposer
            client={client}
            projectId={projectId}
            {...(recentSessionProfile ? { recentProfile: recentSessionProfile } : {})}
            onClose={() => setDialog("none")}
            onCreated={() => {
              setDialog("none");
              void refresh();
            }}
            onStarted={(featureId) => {
              setDialog("none");
              void refresh().then(() => setSelectedId(featureId));
            }}
          />
        </Suspense>
      )}
      {dialog === "project" && (
        <NewProjectDialog client={client} onClose={() => setDialog("none")} onSubmit={addProject} />
      )}
      {/* Steps aside while a panel or dialog one of its steps opened is up,
          and returns on the same step. */}
      {onboardingOpen && projects !== null && projects.length === 0 && intro !== "played" && (
        <Suspense fallback={null}>
          <OnboardingIntro
            client={client}
            started={intro === "started"}
            onStart={() => setIntro("started")}
            onSkipped={() => {
              setOnboardingOpen(false);
              introPlayed();
            }}
          />
        </Suspense>
      )}
      {onboardingOpen && projects !== null && (intro !== "waiting" || projects.length > 0) && panel === "none" && dialog === "none" && !contactOpen && (
        <Suspense fallback={null}>
          <OnboardingWalkthrough
            client={client}
            step={onboardingStep}
            onStep={setOnboardingStep}
            mode={mode}
            state={{
              hasProjects: projects.length > 0,
              repoCount,
              agentCount: profiles.length,
              stageCount: stages.length,
              stagesWithAgents: stages.filter((stage) => stage.defaultAgentProfileId).length,
              reviewed: onboardingReviewed,
            }}
            onNewProject={() => setDialog("project")}
            onOpenRepositories={() => setPanel("repos")}
            onOpenAgents={() => {
              setOnboardingReviewed((current) => ({ ...current, agents: true }));
              setAgentsIntent(null);
              setPanel("agents");
            }}
            onOpenPipeline={() => {
              setOnboardingReviewed((current) => ({ ...current, pipeline: true }));
              setPanel("pipeline");
            }}
            onDismiss={() => setOnboardingOpen(false)}
            onDone={() => setOnboardingOpen(false)}
          />
        </Suspense>
      )}
    </>
  );

  /*
   * Their own boundary with a null fallback, so a lazy panel does not blank
   * the board behind it.
   */
  const panels = (
    <Suspense fallback={null}>
      {panel === "pipeline" && (
        <StageConfig
          client={client}
          projectId={projectId}
          pipelineId={pipelineId}
          stages={stages}
          features={features}
          profiles={profiles}
          onClose={() => setPanel("none")}
          onChanged={refresh}
        />
      )}
      {panel === "repos" && (
        <RepositoriesPanel client={client} projectId={projectId} onClose={() => setPanel("none")} />
      )}
      {panel === "agents" && (
        <AgentsPanel
          key={agentsIntent?.editId ?? (agentsIntent?.new ? "new" : "list")}
          client={client}
          profiles={profiles}
          initialAction={agentsIntent ?? undefined}
          onClose={() => {
            setPanel("none");
            setAgentsIntent(null);
          }}
          onChanged={refresh}
        />
      )}
    </Suspense>
  );

  const spend = projectId ? (
    <a
      className="spend-button"
      href="/analytics"
      aria-label="Analytics"
      title="Analytics"
      aria-current={screen === "analytics" ? "page" : undefined}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 13.5h11" />
        <path d="M4.5 13.5V8.5" />
        <path d="M8 13.5V3.5" />
        <path d="M11.5 13.5V6.5" />
      </svg>
    </a>
  ) : null;

  /* On the board screen and on Analytics, where each segment links back. */
  const boardToggle =
    screen === "analytics" ? (
      <BoardModeToggle
        mode={null}
        locked={swarmAccess.plan === "excluded"}
        hrefFor={(next) => boardHref("/", window.location.search, { mode: next })}
      />
    ) : screen === "board" ? (
      <BoardModeToggle
        mode={boardMode}
        locked={swarmAccess.plan === "excluded"}
        hrefFor={(next) => boardHref(window.location.pathname, window.location.search, { mode: next })}
        onSelect={(next) => {
          setBoardMode(next);
          rememberBoardMode(swarmStorage, next);
          window.history.replaceState(
            null,
            "",
            boardHref(window.location.pathname, window.location.search, { mode: next }),
          );
        }}
      />
    ) : undefined;

  const swarmGatePage =
    swarmGateState === "loading" ? (
      <SwarmPageSkeleton />
    ) : swarmGateState === "subscribe" ? (
      <SwarmSubscribe canUpgrade={swarmAccess.canUpgrade} />
    ) : swarmGateState === "waitlist" ? (
      <SwarmWaitlist state={waitlist} onJoin={joinWaitlist} />
    ) : swarmGateState === "unavailable" ? (
      <SwarmUnavailable onRetry={swarmFlag.retry} />
    ) : null;

  const hasProjects = (projects?.length ?? 0) > 0;
  /** Still loading, so the board must not claim to be empty. */
  const boardPending = projects === null || (projectId !== null && loadedFor !== projectId);

  /* The board's tools as one list, for both the row and the menu. */
  /* Board, Sessions and Pipeline are about cards, so a swarm leaves them out. */
  /*
   * Only where the swarm board is on screen: `swarming` alone left a failed
   * project list with no way out.
   */
  const onSwarmBoard = swarming && projectId !== null && hasProjects && swarmGateState === "open";
  const actions: NavAction[] = onSwarmBoard
    ? [
        { id: "agents", label: "Agents", onSelect: () => { setAgentsIntent(null); setPanel("agents"); } },
        ...(hasProjects ? [{ id: "repos", label: "Repositories", onSelect: () => setPanel("repos") }] : []),
      ]
    : [
        { id: "board", label: "Board", href: "/", current: screen === "board" },
        { id: "artifacts", label: "Artifacts", href: "/artifacts", current: screen === "artifacts" },
        { id: "sessions", label: "Sessions", href: "/sessions", current: screen === "sessions" },
        { id: "agents", label: "Agents", onSelect: () => { setAgentsIntent(null); setPanel("agents"); } },
        ...(hasProjects
          ? [
              { id: "pipeline", label: "Pipeline", onSelect: () => setPanel("pipeline") },
              { id: "repos", label: "Repositories", onSelect: () => setPanel("repos") },
            ]
          : []),
      ];

  const bottom = (
    <>
      <BottomBar onContact={() => setContactOpen(true)} />
      <Suspense fallback={null}>
        {contactOpen && <ContactDialog client={client} onClose={() => setContactOpen(false)} />}
      </Suspense>
    </>
  );

  if (projects === null) {
    return (
      <div className="app" aria-busy={!loadError || undefined}>
        <TopBar
          showSignOut={showSignOut}
          actions={actions}
          meta={spend}
          onContact={() => setContactOpen(true)}
          picker={<Skeleton className="skeleton-picker" />}
          search={workScreen ? <Skeleton className="skeleton-search" /> : undefined}
          primary={workScreen ? <Skeleton className="skeleton-btn" /> : undefined}
        />
        {loadError && (
          <div className="setup-prompt" role="alert">
            <span>{loadError}</span>
            <button
              className="btn"
              onClick={() => {
                setLoadError("");
                loadProjectList();
              }}
            >
              Retry
            </button>
          </div>
        )}
        {screen === "sessions" ? (
          <SessionsListSkeleton framed />
        ) : screen === "artifacts" ? (
          <ArtifactsGridSkeleton framed />
        ) : screen === "analytics" ? (
          <AnalyticsPageSkeleton />
        ) : swarming ? (
          <SwarmPageSkeleton />
        ) : (
          <BoardSkeleton projectId={projectId} />
        )}
        {panels}
        {dialogs}
        {bottom}
      </div>
    );
  }

  if (projects.length === 0) {
    return (
      <div className="app">
        <TopBar
          showSignOut={showSignOut}
          actions={actions}
          meta={spend}
          onContact={() => setContactOpen(true)}
          boardToggle={boardToggle}
          primary={
            <button className="btn btn-primary" onClick={() => setDialog("project")}>
              New project
            </button>
          }
        />
        {swarming && swarmGatePage ? (
          swarmGatePage
        ) : (
          <div className="empty-state empty-project">
            <div className="empty-pipeline" aria-hidden="true">
              <span>Brief</span><span>Build</span><span>Review</span><span>Ship</span>
            </div>
            <h1>Your next feature starts here.</h1>
            <p className="muted">Connect a repository, describe the work, and let your agents take it through the pipeline. You decide when it moves forward.</p>
            <button className="btn btn-primary" onClick={() => setDialog("project")}>
              New project
            </button>
          </div>
        )}
        {panels}
        {dialogs}
        {bottom}
      </div>
    );
  }

  return (
    <div className="app">
      <TopBar
        showSignOut={showSignOut}
        actions={actions}
        showSwarmSwitcher={onSwarmBoard}
        meta={spend}
        onContact={() => setContactOpen(true)}
        picker={
          <ProjectPicker
            projects={projects}
            projectId={projectId}
            onSelect={setProjectId}
            onNewProject={() => setDialog("project")}
            onOpenProject={desktop ? (id) => { window.open(`/?project=${encodeURIComponent(id)}`, "_blank", "noopener,noreferrer"); } : undefined}
          />
        }
        boardToggle={boardToggle}
        search={
          workScreen && !swarming ? (
            <BoardSearch
              value={query}
              onChange={setQuery}
              matches={features.filter((f) => matchesQuery(f, query)).length}
              onCommands={beta ? () => setCommandsOpen(true) : undefined}
            />
          ) : undefined
        }
        primary={
          workScreen && !swarming ? (
            sessionsList ? (
              <>
                {archivedSessionCount > 0 && <a className="btn btn-ghost" href="/sessions?archived=true">Archived ({archivedSessionCount})</a>}
                <button className="btn btn-primary" title="New session (n)" aria-pressed={composingSession} onClick={startNew}>
                  New session
                </button>
              </>
            ) : (
              <button className="btn btn-primary" title="New card (n)" onClick={() => setDialog("feature")}>
                New card
              </button>
            )
          ) : undefined
        }
      />

      {/* Ahead of the setup prompt: a team with no compute left cannot act on
          the advice below it. */}
      {/* The swarm page carries its own banner. */}
      {!swarming && <OutOfCompute />}
      <LowDiskSpace />

      {!boardPending && setupNeeded && (
        <div className="setup-prompt">
          <span>{setupNeeded.message}</span>
          <button className="btn btn-primary" onClick={() => setPanel(setupNeeded.panel)}>
            {setupNeeded.action}
          </button>
        </div>
      )}
      {loadError && (
        <div className="setup-prompt" role="alert">
          <span>{loadError}</span>
          <button
            className="btn"
            onClick={() => {
              setLoadError("");
              setLoadedFor(undefined);
              void refresh();
            }}
          >
            Retry
          </button>
        </div>
      )}

      <div className="board-workspace">
      {screen === "sessions" && (!beta || archivedSessionsPage) ? (
        // Its own boundary, so the chunk load does not blank the chrome.
        <Suspense fallback={<SessionsListSkeleton framed />}>
          <SessionsPage key={projectId} client={client} projectId={projectId} profiles={profiles} archiveOnly={archivedSessionsPage} />
        </Suspense>
      ) : screen === "artifacts" ? (
        <Suspense fallback={<ArtifactsGridSkeleton framed={!artifactsCardId} />}>
          <ArtifactsPage client={client} projectId={projectId} cardId={artifactsCardId} />
        </Suspense>
      ) : screen === "analytics" ? (
        <Suspense fallback={<AnalyticsPageSkeleton />}>
          <AnalyticsPage client={client} projectId={projectId} />
        </Suspense>
      ) : swarming && swarmGatePage ? (
        swarmGatePage
      ) : swarming && projectId ? (
        /* Its own boundary, with the swarm page's skeleton. */
        <Suspense fallback={<SwarmPageSkeleton />}>
          <SwarmBoard
            projectId={projectId}
            client={client}
            surfaces={swarmSurfaces}
            repositoriesMissing={repoCount === 0}
            onAddRepository={() => setPanel("repos")}
            onNewAgent={() => {
              setAgentsIntent({ new: true });
              setPanel("agents");
            }}
            onManageAgents={() => {
              setAgentsIntent(null);
              setPanel("agents");
            }}
            agentProfiles={profiles}
          />
        </Suspense>
      ) : boardPending ? (
        <BoardSkeleton projectId={projectId} />
      ) : (
      <Board
        key={projectId}
        view={screen === "sessions" ? "list" : "board"}
        sessions={sessions}
        onClearQuery={() => setQuery("")}
        onFocusedReviewChange={setFocusedReview}
        drawerOpen={selected !== null || (sessionsList && composingSession)}
        query={query}
        stages={stages}
        features={features}
        profiles={profiles}
        runStatusByFeature={runStatus}
        lastOutputByFeature={lastOutput}
        pulses={pulses}
        spendByFeature={spendByFeature}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onNewCard={startNew}
        mascots={mascots}
        onDismissMascots={dismissMascots}
        onMove={(featureId, stageId) => {
          // Optimistic: the card lands where it was dropped, and the refetch
          // settles the truth.
          const card = features.find((feature) => feature.id === featureId);
          const fromIndex = card?.currentStageId
            ? stages.findIndex((stage) => stage.id === card.currentStageId)
            : -1;
          const toIndex = stageId ? stages.findIndex((stage) => stage.id === stageId) : -1;
          // A forward drop would have started an agent. The move still
          // happens; the note says why the agent did not start.
          const movingForward = toIndex > fromIndex;
          setFeatures((current) =>
            current.map((f) => (f.id === featureId ? { ...f, currentStageId: stageId, status: "active" } : f)),
          );
          void client
            .moveFeature(featureId, stageId)
            .then(() => {
              setLoadError("");
              if (movingForward && repoCount === 0) toast.note(REPOSITORY_SETUP_MESSAGE);
            })
            // The refetch snaps the card back, so say why.
            .catch((err: unknown) =>
              setLoadError(`The move was refused: ${err instanceof Error ? err.message : String(err)}`),
            )
            .finally(() => void refresh());
        }}
        onAssignAgent={async (stageId, profileId) => {
          const stageName = stages.find((s) => s.id === stageId)?.name ?? "this stage";
          setStages((current) =>
            current.map((s) => (s.id === stageId ? { ...s, defaultAgentProfileId: profileId } : s)),
          );
          try {
            await client.updateStage(stageId, { defaultAgentProfileId: profileId });
            await refresh();
          } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
              toast.fail("This project is no longer available.");
              loadProjectList();
            } else {
              toast.fail(`Could not change the agent for ${stageName}. Try again.`);
            }
            await refresh();
          }
        }}
        onEditAgent={(profileId) => {
          setAgentsIntent({ editId: profileId });
          setPanel("agents");
        }}
        onNewAgent={() => {
          setAgentsIntent({ new: true });
          setPanel("agents");
        }}
        onFinish={(featureId) => {
          // Optimistic like a move. The card keeps its stage, as on the
          // server.
          setFeatures((current) =>
            current.map((f) => (f.id === featureId ? { ...f, status: "done" } : f)),
          );
          void client
            .finishFeature(featureId)
            .then(() => setLoadError(""))
            .catch((err: unknown) =>
              setLoadError(`The move was refused: ${err instanceof Error ? err.message : String(err)}`),
            )
            .finally(() => void refresh());
        }}
      />
      )}

      {/* Its own boundary, like the panels. */}
      {workScreen && selected && focusedReview && wideReview && (
        <section className="review-chat" aria-label="Card conversation">
          <header className="review-chat-heading">
            <h2>Chat</h2>
            <span>{selected.title}</span>
          </header>
          <div className="review-chat-body" ref={setChatHost} tabIndex={-1} />
        </section>
      )}
      <Suspense fallback={null}>
        {sessionsList && composingSession && !selected && projectId && (
          <section className="drawer session-compose-drawer" aria-label="New session">
            <SessionComposer
              client={client}
              projectId={projectId}
              {...(recentSessionProfile ? { recentProfile: recentSessionProfile } : {})}
              onCancel={() => setComposingSession(false)}
              onStarted={(featureId) => {
                void refresh().then(() => {
                  setComposingSession(false);
                  setSelectedId(featureId);
                });
              }}
            />
          </section>
        )}
        {workScreen && !swarming && selected && (
          <FeatureDrawer
            client={client}
            feature={selected}
            chatHost={chatHost}
            initialTab={screen === "sessions" ? "activity" : "overview"}
            stages={stages}
            profiles={profiles}
            runsVersion={runTicks[selected.id] ?? 0}
            onClose={() => setSelectedId(null)}
            onChanged={refresh}
            onDeleting={handleDeleting}
            onDeleted={handleDeleted}
            onSelectFeature={setSelectedId}
            onEvent={recordEvent}
            onOpenRepositories={() => setPanel("repos")}
          />
        )}
      </Suspense>
      </div>
      {panels}
      {dialogs}
      {bottom}
    </div>
  );
}

/**
 * The console's chrome. One row above 720px. Below it, two lines on purpose:
 * the project picker, then the board switch, Spend, the gear and Sign out.
 */
function TopBar({
  actions = [],
  primary,
  picker,
  boardToggle,
  showSwarmSwitcher = false,
  search,
  meta,
  onContact,
  showSignOut,
}: {
  actions?: NavAction[];
  /** The one button that stays out of the menu at every width. */
  primary?: React.ReactNode;
  picker?: React.ReactNode;
  /** Pipeline or Swarms. Beside the picker, never in the menu. */
  boardToggle?: React.ReactNode;
  /** The swarm board mounts its live switcher here, before Configure. */
  showSwarmSwitcher?: boolean;
  search?: React.ReactNode;
  meta?: React.ReactNode;
  onContact: () => void;
  showSignOut: boolean;
}) {
  const beta = useBetaTesters();
  /*
   * Labelled in words where the row uses icons. Contact and the changelog
   * repeat the bottom bar's links.
   */
  const entries: NavAction[] = [
    ...actions,
    { id: "contact", label: "Contact", onSelect: onContact },
    { id: "changelog", label: "Changelog", href: CHANGELOG_URL, external: true },
    { id: "settings", label: "Settings", href: "/settings" },
    ...(showSignOut ? [{ id: "signout", label: "Sign out", onSelect: () => void signOut() }] : []),
  ];

  return (
    <>
    <header className="topbar workspace-nav">
      <div className="workspace-identity">
        <BrandLockup />
        {picker && <div className="workspace-project">{picker}</div>}
      </div>
      {/* Beside the picker: which project, then which of its boards. */}
      {boardToggle}
      <span className="topbar-spacer" />
      {meta}
      <div className="workspace-actions">
        <a className="btn btn-ghost settings-gear" aria-label="Settings" title="Settings" href="/settings">
          <GearMark />
        </a>
        {showSignOut && <SignOutButton onClick={() => signOut()} />}
      </div>
    </header>
    <div className="workspace-toolbar">
      <nav className={showSwarmSwitcher ? "topbar-nav topbar-nav-swarms" : "topbar-nav"} aria-label="Board">
        {actions.filter((action) => !beta || action.href !== undefined).map((action) =>
          action.href === undefined ? (
            <button key={action.id} className="btn btn-ghost" onClick={action.onSelect}>
              {action.label}
            </button>
          ) : (
            <a
              key={action.id}
              className="btn btn-ghost"
              href={action.href}
              target={action.external ? "_blank" : undefined}
              rel={action.external ? "noreferrer" : undefined}
              aria-current={action.current ? "page" : undefined}
            >
              {action.label}
            </a>
          ),
        )}
        {showSwarmSwitcher && <div id="swarm-switcher-slot" className="workspace-swarm-switcher" />}
        {beta && actions.some((action) => action.href === undefined) && <ConfigureMenu actions={actions.filter((action) => action.href === undefined)} />}
      </nav>
      <NavMenu actions={entries} />
      <span className="topbar-spacer" />
      {(search || primary) && (
        <div className="workspace-tools">
          {search}
          {primary}
        </div>
      )}
    </div>
    </>
  );
}
