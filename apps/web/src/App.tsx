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
 * Everything below here is fetched when it is first needed.
 *
 * One bundle meant someone opening the sign-in page also downloaded
 * the settings pages, the session viewer, the diff review, and every
 * drawer on the board, none of which they can reach until they are
 * signed in. What stays eager is what the first screen actually
 * renders: the board, the sign-in form, and the small dialogs, which
 * are opened often enough that a fetch on click would show.
 *
 * Named exports, so each import is mapped to the default shape lazy
 * expects rather than the files being changed to suit it.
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
/* The swarm board is a second board, and most people open the first
 * one: its tree, its outline and its dialog stay out of the bundle
 * until somebody picks Swarms. */
const SwarmBoard = lazy(() => import("./components/SwarmBoard.js").then((m) => ({ default: m.SwarmBoard })));

/**
 * What a route shows while its code arrives.
 *
 * Shaped like the page that is coming, so a slow chunk holds the
 * layout rather than flashing a blank tab (or the empty-project copy
 * the board used to show while its list was still in flight).
 */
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
  // Bumped when the server's model list replaces the bundled snapshot,
  // so an open picker re-renders with the models the refresh added.
  const [catalogEpoch, setCatalogEpoch] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void client.getModelCatalog().then((catalog) => {
      if (cancelled || !installModelCatalog(catalog)) return;
      setCatalogEpoch((epoch) => epoch + 1);
    }).catch(() => {
      // The bundled snapshot still answers. A refresh that has not
      // landed yet, or a server that cannot be reached, is not an error
      // the board needs to show.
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
  // Membership and billing are pages, not drawers: they have room,
  // and an address that survives reload.
  if (window.location.pathname === "/settings") return <SettingsPage client={client} />;
  // Ahead of the session check on purpose: what shipped is not private,
  // and a release link shared in an issue has to open for whoever
  // follows it rather than showing them a sign-in form.
  if (window.location.pathname === "/changelog") return <ChangelogPage client={client} />;
  // Reached from the reset email, with no session and nothing else open.
  if (window.location.pathname === "/reset-password") return <ResetPassword />;
  // A card's conversation in its own tab; the SPA fallback serves it.
  const session = window.location.pathname.match(/^\/session\/([0-9a-f-]{36})$/);
  if (session) return <SessionPage client={client} featureId={session[1]!} />;
  // An artifact in its own tab, from the viewer's pop-out control.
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
   * Whether the session has ever resolved.
   *
   * The session hook goes pending again on every refetch, including the
   * one that follows signing up. Blanking the screen for those unmounts
   * the sign-in component and throws away what it was showing, which
   * silently swallowed the "confirm your email" step: the person filled
   * the form, the mail went out, and they were handed the sign-in form
   * again as though nothing had happened.
   */
  const [sessionSettled, setSessionSettled] = useState(false);

  useEffect(() => {
    if (!isPending) setSessionSettled(true);
  }, [isPending]);

  // Installing the App and connecting a GitHub account both leave for
  // github.com and come back here with the outcome in the address.
  useGitHubOutcome();

  useEffect(() => {
    // A dead server is not multi mode: sending someone to a sign-in
    // form that can never work misdiagnoses the outage as their fault.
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
  // Local mode runs as a single user with no sign in.
  if (mode === "multi" && !session) return <SignIn social={social} callbackURL={signInCallbackURL()} />;
  if (mode === "multi" && session) {
    return <FirstTeamGate userName={session.user.name ?? ""} />;
  }
  return <BoardScreen showSignOut={false} mode="local" />;
}

/**
 * Everything in multi mode belongs to an organization, so an account
 * without one is prompted to name a team before it reaches the board.
 * The check lives in its own component so the organizations hook only
 * runs signed in, and "created" short-circuits it: the hook's cache
 * does not refresh on its own.
 */
function FirstTeamGate({ userName }: { userName: string }) {
  const { data: organizations, isPending, error } = useListOrganizations();
  const [created, setCreated] = useState(false);
  if (isPending && !created) return <PageSkeleton />;
  /**
   * A failed lookup is not an account without a team. Reading it as one
   * showed the onboarding screen to an existing member, and creating a
   * team from there switched them into an empty organization, hiding
   * the board they actually work on.
   */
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

/** What /api/team/invitations answers with: only offers accept would honour. */
interface PendingInvitation {
  id: string;
  organizationName: string;
}

/**
 * An account with no organization is not always one that should found
 * a team. An invitee who signed up at the root instead of through the
 * invitation link still has that invitation pending, and opening on
 * "name your team" buries the team they were actually asked to join.
 *
 * An offer, not a redirect: a redirect walls off creating a team until
 * every invitation is declined, and a broken invitation would wall it
 * off forever. The server already filters to invitations the accept
 * endpoint would honour (pending, unexpired, oldest first), so nothing
 * offered here can bounce.
 */
function FirstTeam({ userName, onCreated }: { userName: string; onCreated: () => void }) {
  const [invites, setInvites] = useState<PendingInvitation[] | null>(null);
  /**
   * A lookup that failed is not an account with no invitations. Read
   * as one it showed "name your team" to somebody who had a team
   * waiting: they founded a second, empty organization, and because
   * this screen only runs while an account has none, the invitation
   * was never offered here again. The gate above draws the same
   * distinction for the same reason.
   */
  const [lookupFailed, setLookupFailed] = useState(false);
  const [createInstead, setCreateInstead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // Warm the CreateTeam chunk while the invitations load, so the
    // common no-invitations answer does not then wait on a download.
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
  /*
   * Said out loud, with both doors open. A failed lookup must still not
   * block onboarding, so creating a team stays available; what it must
   * not do any more is pretend the answer was "nothing waiting".
   */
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
  // Sessions and analytics are sibling tabs of the board inside the same
  // chrome, so those addresses land here and only the slab between the
  // topbar and the bottom bar differs. Navigation is full page loads,
  // so reading the address once at render is the routing. Trailing
  // slashes are tolerated: the SPA fallback serves "/sessions/" too,
  // and answering it with the board under a sessions address helped
  // nobody.
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const screen = workspaceScreen(path);
  const artifactsRoute = parseArtifactsRoute(path);
  const artifactsCardId = artifactsRoute && "cardId" in artifactsRoute ? artifactsRoute.cardId : null;
  const workScreen = screen === "board" || (beta && screen === "sessions");
  const [sessions, setSessions] = useState<ProjectSession[]>([]);
  /**
   * Null until the list has answered. An empty array is a real answer
   * ("no projects yet"); starting there showed that copy for a beat on
   * every reload, then swapped in the board.
   */
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(null);
  // Desktop windows remember their own board across reloads and native menu
  // navigation. New windows start with the last used project.
  // The list effect below still re-checks the stored id against the
  // rows the current tenant can see, so a stale value from before an
  // organization switch falls back to the first visible project
  // rather than landing on one this session cannot open.
  const [projectId, setProjectId] = useState<string | null>(() => readProjectSelection(Boolean(desktop)));
  /**
   * Pipeline or Swarms: which board of this project you are looking
   * at. Beside the picker rather than in the address bar's path,
   * because the project is chosen once and the mode decides which
   * board of it you see.
   *
   * Remembered per browser and written into the address, so a reload
   * lands where you were and a link opens the board it was copied
   * from. Pipeline is the default, and stays it for anybody who never
   * touches the toggle.
   */
  const swarmStorage = useMemo(() => browserStorage(), []);
  const [boardMode, setBoardMode] = useState<BoardMode>(() =>
    readBoardMode(window.location.search, swarmStorage),
  );
  const { access: swarmAccess, surfaces: swarmSurfaces } = useSwarmPlan(mode);
  const swarmFlag = useSwarmFlag();
  /** Behind the tab, which everyone sees: a subscription, then the hosted waitlist. */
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
   * Arrived from the landing page's Join waitlist button: open the
   * Swarms tab, and join for them once the gate says they are
   * waitlisted. Kept while the answer is unknown, and while the team has
   * no subscription, so it still joins them once the team has one.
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
   * Which project's board has actually arrived. Undefined means still
   * in flight; null means there is no project to load. Distinct from
   * stages.length === 0, which is also the first paint of a board that
   * has its stages on the way, and used to render as Backlog + Done.
   */
  const [loadedFor, setLoadedFor] = useState<string | null | undefined>(undefined);
  const refreshSeq = useRef(0);
  /** The project list, readable from refresh without putting it in that callback's deps. */
  const projectsHeld = useRef(projects);
  projectsHeld.current = projects;
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [runStatus, setRunStatus] = useState<Record<string, string | undefined>>({});
  const [runTicks, setRunTicks] = useState<Record<string, number>>({});
  /** The agent's latest line per card, straight off the board stream. */
  const [lastOutput, setLastOutput] = useState<Record<string, string | undefined>>({});
  const [pulses, setPulses] = useState<Record<string, CardPulse | undefined>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /**
   * The new session composer, open where a card's drawer would be on
   * the Sessions tab. Exclusive with a selected card: the pane shows
   * one or the other.
   */
  const [composingSession, setComposingSession] = useState(false);
  const sessionsList = beta && screen === "sessions";
  /** The primary action: a session on the Sessions tab, a card everywhere else. */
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
  /**
   * How the Agents panel should open. Stays off the panel union because
   * `"agents"` is compared as a string by the nav and setupNeeded.
   * Cleared when the panel closes, so a later open from the nav is
   * the list, not last sitting's editor.
   */
  const [agentsIntent, setAgentsIntent] = useState<{ editId?: string; new?: boolean } | null>(null);
  const [dialog, setDialog] = useState<"none" | "feature" | "project">("none");
  /**
   * The board's search, held here rather than in the field.
   *
   * Deliberately not persisted and not in the address: a filtered board
   * that survived a reload would be a board with cards missing and no
   * memory of why, which is the failure this console keeps designing
   * against.
   */
  const [query, setQuery] = useState("");
  // The keys Settings lists under Keyboard shortcuts (keyboard-shortcuts.ts).
  // N and / work for everyone; the command menu is a beta tester's.
  // sessionsList is a dependency because N starts a session there and a
  // card on the board, and workScreen is true on both.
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
  /** Opened from the bottom bar and from the menu; one dialog either way. */
  const [contactOpen, setContactOpen] = useState(false);
  const [usage, setUsage] = useState<ProjectUsage | null>(null);
  const spendByFeature = useMemo(() => {
    const map: Record<string, FeatureSpend> = {};
    for (const row of usage?.byFeature ?? []) map[row.featureId] = row;
    return map;
  }, [usage]);
  /** A board-level load or action failure, shown under the topbar. */
  const [loadError, setLoadError] = useState("");
  /**
   * Null until this project's repositories have been read. Zero is the
   * warning: agents have nowhere to work, and the prompt opens the
   * panel that adds one.
   */
  const [repoCount, setRepoCount] = useState<number | null>(null);
  /** The project the current count belongs to. A panel change is not a new project. */
  const repoCountFor = useRef<string | null>(null);
  /**
   * Whether to open the onboarding walkthrough, from the person's own
   * flag. Starts closed, and a failed read leaves it closed: an
   * unwanted dialog over the board is worse than a missed one, which
   * Settings, Account can still bring back.
   */
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  /**
   * Kept for the tab, because the GitHub step leaves for Settings with a
   * full page load and coming back should land on the step it left.
   */
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep>(() => {
    try {
      const saved = sessionStorage.getItem("bento.onboarding-step");
      return ONBOARDING_STEPS.find((id) => id === saved) ?? "repository";
    } catch {
      return "repository";
    }
  });
  /**
   * Whether the person opened Agents or Pipeline from the walkthrough.
   * Both arrive filled with Bento's defaults, so their checks stay grey
   * until somebody has looked. Kept for the tab, like the step.
   */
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
      // Best effort, like the step.
    }
  }, [onboardingReviewed]);
  /**
   * The intro, once per browser, for an account with no projects yet
   * whose walkthrough is on. Usually that is a first sign in, but it is
   * also someone who never made a project and turned the walkthrough
   * back on, which is fine: they are at the same starting point. It
   * waits on a choice, skip or start, and
   * the walkthrough only opens when somebody starts it. "started" keeps
   * the intro behind the walkthrough until that is put away or a step
   * opens a panel, and from then on it counts as played.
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
      // Without storage it shows again next time, which is harmless.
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
      // Private browsing can refuse storage; the step is a convenience.
    }
  }, [onboardingStep]);
  const toast = useToast();
  /**
   * Whether the quiet board's mascots come out, from the person's own
   * flag. Starts hidden, and a failed read leaves them hidden:
   * Settings, Account can still bring them back.
   */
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
  /**
   * Where focus goes once a deleted card has left the board, and which
   * card leaving is the signal to place it. Held until the refetch
   * lands: focusing sooner would put the cursor on the row that is
   * about to be removed.
   */
  const [focusAfterDelete, setFocusAfterDelete] = useState<{ deletedId: string; cardId: string | null } | null>(null);
  /**
   * The selection, readable from the board stream's handler without
   * putting it in that effect's dependencies: re-subscribing the
   * stream every time somebody opens a card would drop the events it
   * exists to carry.
   */
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  /**
   * The card this tab is deleting right now.
   *
   * Its own event comes back on the board stream like everybody else's,
   * and in practice it arrives before the DELETE response does: the
   * server emits on the bus inside the handler, so the stream beats the
   * round trip. Without this the tab that pressed the button would tell
   * itself its card was deleted by somebody else, which is the one
   * message this feature was careful not to send.
   */
  const deletingRef = useRef<string | null>(null);
  const usageGate = useRef(createRequestGate());
  const usageProjectRef = useRef<string | null>(null);

  /**
   * Agents are not scoped to a project, so they load independently:
   * otherwise you could not add one before creating your first project.
   */
  const refresh = useCallback(async () => {
    // A failed load must not masquerade as an empty board: "No projects
    // yet" on a network error invites recreating projects that exist.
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
      if (screen === "artifacts") {
        setLoadedFor(forProject);
        if (projectsHeld.current !== null) setLoadError("");
        return;
      }
      const [pipeline, featureRows, snapshot, conversations] = await Promise.all([
        // Remembers the stage count, so this project's next skeleton is its width.
        loadBoardPipeline(client, forProject),
        client.listFeatures(forProject),
        // The run status behind every card's face. Seeding it here
        // rather than only from live board events: a run that started
        // before this page opened (or while its stream was down) never
        // emits into a fresh session, so the card used to read
        // "not started" while its agent worked.
        client.getBoardSnapshot(forProject),
        beta && screen === "sessions" ? client.listSessions(forProject) : Promise.resolve(null),
      ]);
      if (seq !== refreshSeq.current) return;
      setStages(pipeline.stages);
      setPipelineId(pipeline.id);
      setFeatures(featureRows);
      setSessions(conversations?.sessions ?? []);
      setRunStatus(snapshot.statuses);
      setLastOutput(snapshot.outputs);
      setLoadedFor(forProject);
      // A listProjects failure leaves `projects` null; clearing the
      // error here would hide it under an infinite skeleton.
      if (projectsHeld.current !== null) setLoadError("");
    } catch (err) {
      if (seq !== refreshSeq.current) return;
      // Mark this project attempted so the skeleton does not spin
      // forever over a banner that already said the load failed.
      setLoadedFor(forProject);
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [projectId, beta, screen]);

  const loadProjectList = useCallback(() => {
    const wantedFeature = new URLSearchParams(window.location.search).get("feature");
    void client
      .listProjects()
      .then(async (rows) => {
        setProjects(rows);
        // The selection is rebuilt rather than kept: after an
        // organization switch the project it names belongs to a tenant
        // this session can no longer see, and every panel keyed on it
        // would go on describing that one.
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
    // Only a different project forgets the count. Opening a panel used
    // to clear it first, so the warning vanished and a board with no
    // agents flashed "No coding agents yet" until the refetch returned.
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
        // Keep the last count for this project. A failed read must not
        // claim there are no repositories, and must not drop a warning
        // that was already on screen. The start routes still refuse.
      });
    return () => {
      cancelled = true;
    };
    // Closing the Repositories panel is when a repository just added
    // should clear the warning. The count stays up while that refetch
    // is in flight.
  }, [projectId, panel]);

  useEffect(() => {
    if (panel !== "agents") setAgentsIntent(null);
  }, [panel]);

  // Wait until the list confirms this tenant can see the selected project.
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
    // Drop the previous project's cards immediately: leaving them up
    // under the next project's name is the same class of lie as the
    // empty-board flash, and the skeleton covers the gap.
    setStages([]);
    setFeatures([]);
    setRunStatus({});
    setLastOutput({});
    setPulses({});
    void refresh();
  }, [refresh]);

  // Spend is shown, never enforced: the figure comes from whatever the
  // agent CLI printed, and most print nothing, so it is not a number to
  // make decisions on behalf of anyone.
  //
  // Only the newest fetch may write. Board snapshots refetch this on
  // every coalesced event, and a slower older reply used to overwrite
  // a newer one, so a completed card dropped from $4.20 back to $1.10.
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
        // Keep last-known figures for this project. A blip must not
        // blank every completed card.
      });
  }, [projectId, features]);

  // Board events tell us a card moved or a run changed state. Status
  // lands optimistically; the refetch is coalesced so a burst of events
  // costs one round trip instead of one per event. The shared Board
  // and Sessions workspace uses one subscription. Legacy Sessions
  // still owns its stream, so it must not subscribe here as well.
  useEffect(() => {
    if (!projectId || !workScreen) return;
    let timer: number | null = null;
    const stop = client.streamBoard(
      projectId,
      (event) => {
        const e = event as { featureId?: string; status?: string; type?: string; text?: string };
        /*
         * The other board's, on the same channel. Ignored here rather
         * than handled: nothing on this screen renders a swarm, and
         * falling through to the refresh below re-fetched stages,
         * features and usage several times a second for every viewer
         * of the Pipeline while a swarm ran.
         */
        if (isSwarmEvent(event)) return;
        if (e.type === "run_updated" && e.featureId && e.status) {
          setRunStatus((prev) => ({ ...prev, [e.featureId!]: e.status }));
          // The drawer refetches its runs list on this tick, so a run
          // started elsewhere (another tab, the API, an auto-start) still
          // surfaces its Stop button and its row without reopening.
          setRunTicks((prev) => ({ ...prev, [e.featureId!]: (prev[e.featureId!] ?? 0) + 1 }));
        }
        /*
         * A removal, not an update: the card has to be dropped rather
         * than refetched and redrawn. Only a viewer with that very
         * card open is told, and only when somebody else did it: the
         * tab that pressed Delete has its own message. Anybody else
         * gets the card leaving its lane, which is the whole story of
         * a colleague tidying.
         */
        if (e.type === "feature_deleted" && e.featureId && deletingRef.current !== e.featureId) {
          if (selectedIdRef.current === e.featureId) {
            setSelectedId(null);
            toast.note("The card you had open was deleted.");
          }
        }
        // What the agent last said, shown on the card face so a board of
        // running agents reads as work rather than as spinners.
        if (e.type === "run_output" && e.featureId && e.text) {
          setLastOutput((prev) => ({ ...prev, [e.featureId!]: e.text }));
          return;
        }
        timer ??= window.setTimeout(() => {
          timer = null;
          void refresh();
        }, 250);
      },
      // Board events are not persisted, so whatever fired while the
      // stream was down (a deploy, a dropped connection) is lost.
      // Coming back up is the signal to resync from the snapshot.
      () => void refresh(),
    );
    return () => {
      stop();
      if (timer !== null) clearTimeout(timer);
    };
  }, [projectId, workScreen, refresh, toast]);

  /**
   * A deleted card takes its drawer and its Delete button with it, so
   * focus has nowhere to be restored to. It goes to the card that took
   * its place in the lane, and to the lane's own control when the
   * board is empty.
   */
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
  /** The agent behind the newest session, which the composer starts on. */
  const newestSessionRun = sessions[0]?.latestRun;
  const recentSessionProfile =
    newestSessionRun?.agentCli && newestSessionRun.agentModel
      ? { cli: newestSessionRun.agentCli, model: newestSessionRun.agentModel }
      : profiles.find((p) => p.id === newestSessionRun?.agentProfileId);

  /**
   * Claimed before the request, so this tab knows its own event, and
   * released when the delete was refused: the card is still there for
   * somebody else to remove, and this tab should hear about it.
   */
  const handleDeleting = useCallback((featureId: string | null) => {
    deletingRef.current = featureId;
  }, []);

  /**
   * The card is gone. The neighbour is worked out from the board as it
   * still stands, because the row is only dropped by the refetch that
   * follows; the drawer closes on its own once the list no longer
   * holds the card.
   */
  const handleDeleted = useCallback(
    (featureId: string) => {
      const visible = query.trim() ? features.filter((f) => matchesQuery(f, query)) : features;
      setFocusAfterDelete({ deletedId: featureId, cardId: neighbourCardId(visible, stages, featureId) });
      setSelectedId(null);
      void refresh();
    },
    [features, query, stages, refresh],
  );

  /**
   * A board with no agent cannot run anything, and the cards give no
   * hint why. Name the missing step and offer the panel that fixes it.
   */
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

  /**
   * Both fields in one dialog. As two browser prompts in a row there
   * was no way back from the second: cancelling it discarded the name
   * already typed.
   */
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
      {/* Steps aside while the panel or dialog one of its steps opened
          is up, and comes back on the same step when that closes. */}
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
   * Their own boundary, with nothing to show.
   *
   * These are lazy too, and without a boundary here they would suspend
   * to the one around the whole app: opening a drawer would blank the
   * board behind it for as long as the chunk took. A null fallback
   * because the board is still there and still readable; a spinner
   * over it would be a worse answer than a drawer that arrives a frame
   * later.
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

  /*
   * Rendered on the board screen, where it switches the slab in place,
   * and on Analytics, where it is the way back to either board: each
   * segment is a link to the board, and neither reads as open. Sessions
   * is the card board's own tab, so it leaves the toggle out.
   */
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

  /** What the Swarms tab shows in place of the board, or null when it opens. */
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
  /**
   * The list has not answered, or this project's stages have not. Either
   * way the board is not ready to claim it is empty.
   */
  const boardPending = projects === null || (projectId !== null && loadedFor !== projectId);

  /*
   * The board's tools, as one list.
   *
   * The topbar renders them as a row and the hamburger renders them as
   * a menu, and this is why the two cannot disagree about what exists.
   * The order is the row's order, which is the order they were in
   * before the menu existed.
   */
  /*
   * The swarm board's tools are not the card board's.
   *
   * Board, Sessions and Pipeline are all about cards: a swarm has no
   * stage to configure, no session list of its own, and the board
   * button would point at the board already open. So on the swarm
   * board they are left out. A swarm's agents and how it is run are
   * chosen in the New swarm dialog and changed in its own settings.
   */
  /*
   * And only where the swarm board is the thing actually on screen.
   *
   * `swarming` is true from the moment the mode is remembered, but the
   * swarm board renders under `swarming && projectId` and the two
   * early returns below (no project list yet, no projects at all) draw
   * a skeleton (the swarm page's while `swarming`, else the card
   * board's) without the board toggle. Keyed on
   * `swarming` alone, somebody whose remembered mode is swarms and
   * whose project list fails to load got a topbar with no Board, no
   * Sessions and no toggle: nothing but the URL bar to get out with.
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
              <button className="btn btn-primary" title="New session (n)" aria-pressed={composingSession} onClick={startNew}>
                New session
              </button>
            ) : (
              <button className="btn btn-primary" title="New card (n)" onClick={() => setDialog("feature")}>
                New card
              </button>
            )
          ) : undefined
        }
      />

      {/* Ahead of the setup prompt: a team with no compute left cannot
          act on any advice below it either. The banner links to
          Settings, Billing, so a phone does not land on Appearance
          with that tab off the right edge of the strip. */}
      {/* The swarm page carries its own, above its own header, so a
          swarm does not stack two identical banners. */}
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
      {screen === "sessions" && !beta ? (
        // Its own boundary, like the panels and the drawer: without one
        // the chunk load suspends to the app root and blanks the chrome.
        <Suspense fallback={<SessionsListSkeleton framed />}>
          <SessionsPage client={client} projectId={projectId} profiles={profiles} />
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
        /* A second board of the same project. Its own boundary, like
           the panels: the chunk arrives without blanking the chrome. A
           swarm has no lanes, so its skeleton is the swarm page's own. */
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
          // Optimistic: the card lands in the lane it was dropped on,
          // and the refetch settles the truth. Waiting for the server
          // makes a drop feel like it bounced.
          const card = features.find((feature) => feature.id === featureId);
          const fromIndex = card?.currentStageId
            ? stages.findIndex((stage) => stage.id === card.currentStageId)
            : -1;
          const toIndex = stageId ? stages.findIndex((stage) => stage.id === stageId) : -1;
          // Forward is the drop that would have started an agent. The
          // move still happens; the note is why that agent did not.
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
            // The refetch will snap the card back; without a reason the
            // bounce reads as a glitch rather than a refusal.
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
          // Optimistic like a move, and the card keeps its stage: that
          // is what the server does, and what reopening reads.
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

      {/* Same reason as the panels: the board stays put while the
          drawer's code arrives. */}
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
 * The console's chrome.
 *
 * Above 720px every control is one row. Below it the row is two lines
 * on purpose, in the same order. The project picker takes the first
 * line, so its name stays readable. The board switch, Spend, the gear,
 * and Sign out share the second, so Sign out is not left on a line by
 * itself. Letting the wide row wrap instead squeezed the project name
 * down to its caret and dropped Sign out onto the line under it.
 *
 * The board's other tools stay in the menu behind the hamburger. The
 * search field and the primary action stay out, on the toolbar.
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
  /** The board's tools. Rendered as a row, and as menu entries. */
  actions?: NavAction[];
  /** The one button that stays out of the menu at every width. */
  primary?: React.ReactNode;
  picker?: React.ReactNode;
  /** Pipeline or Swarms. Beside the picker, never in the menu. */
  boardToggle?: React.ReactNode;
  /** The swarm board mounts its live switcher here, before Configure. */
  showSwarmSwitcher?: boolean;
  search?: React.ReactNode;
  /** The spend chip. It stays out of the menu at every width. */
  meta?: React.ReactNode;
  onContact: () => void;
  showSignOut: boolean;
}) {
  const beta = useBetaTesters();
  /*
   * What the row spells out in controls the menu has to spell out in
   * words. The gear is a gear because the row has no space for a word
   * and every console puts settings behind one; a menu is a list of
   * labels, and an unlabelled gear in it would be the only entry you
   * had to recognise rather than read.
   *
   * Contact and the changelog live in the bottom bar, and are repeated
   * here: on a phone the bottom bar is a thumb's reach away, but the
   * menu is where somebody goes looking for "everything else", and the
   * cost of answering that twice is two lines.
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
      {/* Beside the picker it qualifies: which project, then which of
          its boards. The row's own gap separates them. */}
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
