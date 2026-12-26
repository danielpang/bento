# Working in this repository

Conventions that are not obvious from the code, and the reasons behind
them. Read this before adding an endpoint.

## The server is local only

`apps/server` serves one person on a machine they own: the desktop app
starts it through its sidecar, and `bento serve` runs the same server
with no interface. `BENTO_MODE` is always "local". There is no sign in,
no organization, no billing, no web console, and no remote sandbox
provider: a sandbox is a Docker container or a process on this machine.

Some shapes from the hosted product are still in the code with nothing
behind them: `organizationId` parameters and columns (always null), the
tables of the hosted schema, the provisioning loop's list of fallback
drivers, and the branches for a "clone" driver (one that keeps the
checkout inside the machine, as a remote provider did) in the swarm
orchestrator. Do not build on them. When you touch one, prefer removing
it to keeping it working.

A card's board lane (`features.board_stage_id`) is a label a person
sets. Nothing moves a card, starts an agent, or judges work because of
a lane.

## Every new endpoint needs a route check

Any handler that acts on a project, feature, run, or stage must resolve
the entity through an access helper and treat a miss as 404:

```ts
.post("/:id/something", async (c) => {
  const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
  if (!feature) return c.json({ error: "not found" }, 404);
  // ... only now is it safe to act
})
```

The helpers live in `apps/server/src/access.ts`:

| Helper | Use for |
|---|---|
| `canAccessProject(ctx, c, projectId)` | A project id from the body or path |
| `visibleProjectFilter(ctx, c)` | A list query, as the WHERE clause |
| `getAccessibleFeature(ctx, c, id)` | Anything keyed by feature |
| `getAccessibleRun(ctx, c, id)` | Anything keyed by run |
| `getAccessibleStage(ctx, c, id)` | Anything keyed by stage |

404 rather than 403, so a probe cannot learn whether an id exists.

The server has one user, so a helper refuses only an id that does not
exist. Call it anyway: it is the one place a caller's reach is decided,
and a handler that reads its row by hand is a route nobody will check
when a server on another machine takes callers that are not its owner.

## Artifacts are agent output, and must never run as the console

Run artifacts (stage write-ups, mockups, HTML previews) are captured
into `run_artifacts` rows; binary bytes go to the artifact store
(`ctx.artifacts`), text stays inline. Two rules hold everywhere:

1. **Authority lives in Postgres, never in the bucket.** Every read
   goes through `getAccessibleArtifact` and the 404 convention. Store
   keys are bookkeeping; nothing may be served because a key matched.
2. **Agent bytes never execute on the console's origin.** Agents ingest
   untrusted input, so an artifact can carry a prompt injection's
   payload. Markdown renders through react-markdown with raw HTML off;
   HTML previews render only in `<iframe sandbox="allow-scripts">` via
   srcdoc (no `allow-same-origin`, ever); the content route sends
   `Content-Security-Policy: sandbox` plus nosniff and serves HTML and
   SVG as downloads. Loosening any of these hands an injected agent
   the user's session.

## Streams must not hold a database connection

SSE endpoints stream for the length of an agent run. They query the
database twice at setup and then push from the in-process event bus.
They are deliberately excluded from the tenant transaction, because
holding a pooled connection for thirty minutes would drain the pool.

Never add a polling loop to a stream. An earlier version queried run
status every second per viewer, which cost a query per second per open
stream and delayed agent output by up to a second even though the event
was already in hand.

## A reattached run fills its gap from the CLI's record, and never repeats itself

A restart detaches the server from an agent that keeps working in its
container. `recoverInterruptedRuns` reattaches on boot, but attaching
alone recovers nothing the agent said in between: the draining process
drops events once `ctx.draining` is set.

The pattern is the one Claude Code, Codex, opencode, and OpenHands all
use: the agent's own append-only session record is the source of
truth, every message carries a stable native id, and a reader that
comes back resumes from what it already has. In Bento that is
`recover-session.ts`: the reattach path in `resumeInterruptedRun` reads
the CLI's session file through `sessionRecovery.readLogCommand`,
appends what the transcript lacks before consuming a line of the live
stream, and then filters the live stream through `isPersisted` so a
replayed line is dropped by id rather than appended twice. The id set
is a snapshot taken at attach (`loadPersistedIds`), never extended
with live events, because claude-code emits one line per content
block under one message id and a growing set would drop a message's
second block.

So when touching this: an adapter with `sessionRecovery` must give
`persistedIds` an answer for every event shape its stream repeats
(claude-code names tool calls as `tool_use:<id>` and results as
`tool_result:<id>`), and a resume path must call `recoverMissedMessages`
before it reads the stream, not after. The test is "a restart recovers
what the agent said while no server was attached" in `e2e.test.ts`.

An agent that had finished its turn and was only held open for the next
message was not cut off, so a run left behind like that ends as a
released one does (`closeInterruptedRun`: succeeded, or cancelled after
the person's Stop), never as failed. Quitting the desktop app ends every
held agent this way.

## A sandbox is a Docker container or a process on this machine, sandboxed or not

`BENTO_SANDBOX_DRIVER` picks the driver for the whole server: `docker`
(the default), `local-process` or `sandbox-runtime`. What a setting means lives in one
place, `candidateDrivers` in
`apps/server/src/orchestrator/sandbox-driver.ts`, and every run gets
its machine through `provisionWorkspace`, which checks the project
first (a project with no repositories fails the run before a machine
is made) and returns the driver that made the machine. Do not add a
second place that provisions.

`sandbox-runtime` is the local process driver inside the operating
system's sandbox (`SandboxedProcessDriver`, on
`@anthropic-ai/sandbox-runtime`: Seatbelt on macOS, bubblewrap on
Linux). Its provider is still `local-process`, on purpose: the agent is
the person's own CLI with their own logins, so everything decided by
that name (no model proxy, the person's own browser, the CLI asked for
its models) holds, and only what the process can touch changes.
`policyFor` is the one place that says what that is: writes to the
run's worktree, the main repository's `.git` (a worktree commits
there), the agent CLIs' own folders and the package caches; no reads
of the credential stores in `HOME_DENY_READ`, of Bento's folders
outside the worktree, or of a container engine's sockets. Four rules
keep an agent from widening its own sandbox. The `.git` file in a
worktree is the agent's to rewrite, so `gitCheckouts` counts one only
when the repository names the checkout back, and denies writing it.
Whatever git runs or obeys later is denied (`gitDenyWrite`: hooks,
config, the repository's own `HEAD`, `index` and `modules`, other
worktrees' folders, the files tying this worktree to its checkout).
What a CLI runs the next time the person starts it unsandboxed is
denied (`TOOL_HOMES`: settings, hooks, plugins, commands, and for a
tool with a `state` pattern everything in its folder the pattern does
not name, `~/.claude.json` included), which a new entry in
`HOME_WRITE_PATHS` needs an answer for; so an agent cannot save a
change to its own settings. And nothing outside is reachable by a Unix
socket: on macOS an open network includes every socket and a denied
read does not stop a connect, so `withoutOutsideSockets` adds the rule
to the runtime's Seatbelt profile and throws when the profile's shape
changed, rather than run without it. The key agent's socket is taken out of the environment, since the keys
are out of reach, and npx gets a cache of its own. Commits are signed
outside: when the person's own git signs every commit with an SSH key
kept in a file, the run gets `BENTO_COMMIT_SIGN_URL` and git's
`gpg.ssh.program` becomes a script that posts the commit to
`/api/commit-signatures` (`orchestrator/commit-signing.ts`), which
checks the run's grant, takes only a commit or a tag, and signs in the
`git` namespace, so the signature is no use to an SSH server. Any other
setup (OpenPGP, a key held only by an agent, a passphrase, a confined
network) leaves signing off (`gitSigning`). Bento's own
git runs outside the sandbox in checkouts agents wrote, where a nested
repository's config can name a program: read uncommitted work through
`uncommittedChanges` in `worktree.ts`, never a bare `git status`. An agent can still
push with the person's own GitHub login when git reaches it (the macOS
Keychain helper), which is the person's choice: do not close that without
asking. Most
package caches are still shared with the person's own tools, so the
sandbox contains an agent and is not yet proof against a hostile one.

On macOS the Keychain is closed to a sandboxed agent, so it never renews
a Claude login: `ClaudeLoginKeeper` (`orchestrator/claude-login.ts`) has
the person's own `claude` do it outside, before the run starts and every
minute while it lives, one renewal at a time. Claude Code renews only in
the last five minutes, and the process is left to end by itself, since
killing it could lose the new refresh token. It runs in a folder of
Bento's own that no agent can write. The run holds only the
access token, and a new one reaches the live process through
`LiveProtocol.setEnv`. `claudeLoginFiles` denies `.credentials.json` and
the renewal lock, only while the Keychain holds the login, so nothing is
saved as plain text. Do not open the Keychain to agents instead. A run
on an API key, and any run on Linux (where the login is a file), is
untouched.

The network is open unless `BENTO_SANDBOX_ALLOWED_DOMAINS` names hosts,
and a named list also cuts the agent off from Bento's own loopback
server (the thread tools), which nothing adds to it yet. Boot calls
the driver's `prepare`, so a machine without bubblewrap fails the
start with that reason, not every run after it. The bundle copies the
runtime's Linux seccomp helpers to `dist/bin/vendor`.

An existing sandbox row keeps its driver. A failure that is the
project's (git refused the checkout) is shown in git's words, because
that is what the person has to fix; any other provisioning failure
reads "Sandbox failed to provision, we're investigating the issue.
Please try again later." (`SANDBOX_UNAVAILABLE_MESSAGE`, which the
infra failure rules match). Every swarm run that has a task, the final
check's judge included, gets a machine of its own.

## A boot says one short line per step, and the app shows one status

A provision names the CLI of the agent the run is about to spawn
(`agentBinaries: toolchainBinaries([profile.cli])`). Do not add a path
that starts an agent in a machine without provisioning it for that
agent first.

What a boot writes to the transcript is one short line per step that
did something: "Starting sandbox.", "Installing tools.", "Preparing
repositories.", "Starting agent.", "Agent started.". No machine name,
no list of tools, no timings, and nothing for a step that had nothing
to do. A step that went wrong still says so in full.

Those lines are marked as steps (`progress: true` on the message
event; the drivers pass `{ step: true }` to `onProgress`, the executor
to `saySystem`), and the app never shows them as lines. It shows one
status line in plain words ("Starting…" while the machine comes up,
"Working…" once the agent is spawned, "Thinking…" once it said its
first thing: `stepLabel`), only while a step is the latest thing a run
that is still going said. Once anything else follows, or the run ends,
the steps are gone. `foldProgress` in `@bento/core` is that rule, and
`push_event` in the desktop app's `model.rs` keeps it as `Entry::Step`.
Every step is still a row in `run_events`, in order, because a restart
and the stall reaper read what the last one was; do not make the server
update a row in place. A new routine boot line gets the mark; a line
someone should keep reading does not.

A standing note that holds for every run of a card (a tool with no
remote MCP support) is said once per conversation: `prepareRunMcp`'s
notes go through `saidEarlier` in `orchestrator/transcript.ts`, which
looks for the same line in an earlier run of the card, the swarm task,
or the swarm planner.

## A failed run records whose fault it was

`agent_runs.billable` says whether a run counts as the work's: every
run does, except one that Bento or the sandbox failed. A swarm's agent
time and the hours sums read that column. A swarm's agent time also
leaves out a run that ended before its agent started (failed or
cancelled with no `agent_started_at`).

The answer comes from the failure, never from the words it left. The
code that catches a failure knows what threw, and hands `finishRun`
(or `failRunAsInterrupted`) a `RunFault` from
`apps/server/src/orchestrator/run-fault.ts`: `"bento"` when this
server failed (a restart under the run, a `RunRecordingError`, a
driver it could not choose, anything its own code threw while
provisioning), `"sandbox"` when the machine did (a driver that could
not make it, a `SandboxExecError`, an exit the driver marked
`neverStarted`, a machine that stopped, or a CLI it lost: exit 127 from
a process that produced no event at all, because an agent that worked
and then exited 127 did run). A failure with no fault counts as the
work's. Do not decide by matching the run record's sentence: it is
written for the person, and its tail is often the agent's own output.

The infra failure rules (`infra-failures.ts`) are a different
question: whether a swarm run deserves another try without the planner
hearing about it. A new row there changes what is restarted, never
what is counted.

## A machine that was never made is not a worker that stopped

A run that failed before its agent started (its machine could not be
made, the exec stream dropped, the sandbox was gone) is the
sandbox's failure and not the work's, and the infra failure rules
in `apps/server/src/infra-failures.ts` are the one list of those
failures. The coordinator reads that list: a leaf or plan node whose
run died that way goes back to "assigned" and the same tick starts
another agent on it, up to `MAX_SANDBOX_RESTARTS` times, counted in
the node's `sandboxRestarts` flag, before the planner is told. A
planner run that died that way is started again with its own prompt
(the first plan's is empty, a wake's is the folded news) up to the
same bound, because the latch that folds each leaf's news into one
wake was already set for the run that never heard it; before this a
swarm sat in planning until a person pressed retry. An agent that
ran and failed is still the planner's to decide about, on the first
failure.

A reap asked for while an agent is still in the machine is not an
error. `reapSwarmSandbox` and its siblings throw
`SandboxReapDeferred`, the queue worker puts the same job back thirty
seconds later (up to `MAX_SANDBOX_REAP_DEFERRALS`, past which the wait
is the failure it has become; the boot sweep leaves such a machine for
the next sweep rather than starting a chain of its own), and the tick
that ends a swarm asks for its machine only once no run is active: a failed leaf wakes
the planner in the tick that marks the swarm failed, and that run
works in the swarm's own machine, so asking on every tick made every
poll of the reap queue an exception for as long as the planner kept
working. A swarm that ended "failed" does not ask as it ends: a failed
swarm is the one a person retries a leaf or a landing on. Publishing it
(a pull request, combined or stacked: `swarmPublished`) reaps it, and so
does reaching an ending once it was published, because its branch is on
GitHub under a pull request and a planner run restores from there. Not
while its merge queue has a landing queued, landing, conflicted or
failed (`swarmPublishedAndSettled`): a landing lands onto the swarm's
own machine and cannot make it again, and a swarm out of budget or time
keeps landing what its workers finished. Archiving
or deleting it reaps it too, and so does the sweep (at boot and nightly)
once it has sat untouched for `FAILED_SWARM_MACHINE_GRACE_MS`, a week,
because a machine holds disk for as long as it exists.

A swarm's reap takes its leaves' machines after its own
(`reapSwarmWorkerSandboxes`), because only a landed leaf gave its
machine back: a cancelled leaf, a failed one, one a person marked done,
and the final check's judge each kept theirs after the pull request was
open. A completed worker (landed, done, or cancelled) keeps its machine
until `COMPLETED_SWARM_IDLE_MS` (three days) after it was last used, or
after its last run, whichever is later. A swarm that just finished
keeps its own machine for the same window, measured on that machine's
last use and its planner runs. Stopping, archiving, and releasing the
branch still take the machines then. Each finished leaf goes through
the leaf's reap. The branch
release route reaps only the swarm's own machine under its lock
(`leaves: false`) and queues the rest. A swarm released only because it was published keeps
the machine of a leaf that is not landed, done or cancelled, since a
plain retry continues there (`swarmTaskMachineReleasable`). The machine is only a container; the leaf's
checkout is a worktree of the project's repository, and it is removed
only when `hostCheckoutUnsaved` finds no uncommitted file and a local
branch reaching its HEAD. Otherwise the checkout stays for a person;
only "Retry task" (start over) removes it regardless.

A swarm task has one agent at a time, whatever its role. `insertSwarmRun`
refuses any run naming a task that already has a queued, starting, or
running run, and the partial unique index
`agent_runs_one_active_per_swarm_task_idx` refuses it in the database
if a path ever skips that lock. The rows are not the whole story: a
restart that could not reattach closes its run and leaves the agent
running in the machine. So before a task run launches in a machine it
did not just make, `stopLeftoverAgent` attaches to any agent of the
same command, aborts it, and confirms it is gone; one that cannot be
stopped fails the new run as `PREVIOUS_AGENT_RUNNING_PREFIX`, which is
unbilled, rather than putting a second agent on the branch.

Retrying a failed leaf has two meanings. "Retry task" (the retry route
with `fresh: true`) starts it over: the agent stops, the task is marked
`startingOver`, and a job on `swarm.task-start-over` takes its machine
down through `discardSwarmTaskWork` (which also deletes the
branch from the checkout) before the coordinator, which skips a task
so marked, puts a new agent on it cut from the swarm's branch. Done in
the request, a slow provider timed the request out after the agent was
already stopped. Every tick re-queues the job for any task still marked,
so a job a restart lost is not a task stuck restarting. Bento starts a
task over by itself once (`autoStartedOver`) when its sandbox failed past
`MAX_SANDBOX_RESTARTS` or its landing failed because a machine was gone
or could not be started, before the planner is told. The plain retry
continues in the same machine on the same branch.

"Retry task" is the way out of anything, so the console offers it on
every leaf that is not done or cancelled, whatever it is stuck in. It
takes the task's branch out of the merge queue (`withdrawTaskLandings`),
and waits only for a landing moving that branch this moment. Every
retry clears what was said about the last attempt (`accepted`, the
landing failure), because the next one is judged on its own report.
And an accept puts a task's failed or withdrawn landing row back at the
end of the queue (`requeuedLanding`): accept once looked only for a
row, found the failed one, and queued nothing, so a leaf whose landing
failed and whose retry the planner then accepted sat "working" with
nothing to land it and a merge queue retry that refused it.

## An idle card gives its container back after five days

A done or cancelled card's machine is reaped as it finishes, but a card
left on the board kept its container for as long as it stayed there.
`reapIdleCardSandboxes` (`orchestrator/idle-card-sandbox.ts`, at boot
and in the nightly sweep) releases the machine of a card with nothing on
it for `CARD_SANDBOX_IDLE_MS` (five days): no active run, no run queued
or ended since, the card unchanged since, and no machine used since.
Only the container goes; the worktree stays on disk untouched. The
destroy happens under the card's row lock, the one `startRunIfIdle`
takes, after reading the card and its rows again.

## A swarm's machine is reaped only once the swarm is over, and never rebuilt without its work

Swarm 7a33f51d lost three landed tasks this way: a worker failure
briefly made the swarm "failed", a reap of its machine was queued, the
swarm was retried, and the reap ran a second after the planner's turn
ended and destroyed the live machine.

So `reapSwarmSandbox` locks the swarm row and destroys only when the
swarm is gone, done or cancelled (`swarmReleasesMachine`), or, in an
ending a person can still resume (failed, budget_exhausted, timed_out),
published with nothing left in its merge queue, archived, or past
`FAILED_SWARM_MACHINE_GRACE_MS`. A swarm live again keeps
its machine, quietly. It also waits for a landing in flight. And a
swarm machine that is gone is never made again as a fresh clone once
the swarm has landed work: it is restored from GitHub
(`swarmRestoreBundles`), or the run fails as `SWARM_BRANCH_LOST_MESSAGE`,
unbilled, captured as `swarm_branch_lost`, and not restarted by the
coordinator, because another start would find the same nothing. A
worker is refused the same way rather than cut from the base branch.

A reader that needs a swarm's machine and finds its row destroyed stops
with `SandboxGone` (`requireSandbox` in `orchestrator/sandbox-gone.ts`)
rather than working in a machine that is not there.

## Every live swarm is reconciled every minute, and nothing waits on an event that will not come

Ticks used to come only from events (a run ending, a landing, a route)
and boot, so any state with nothing in flight stayed frozen until a
person acted. The watchdog now ticks every swarm in `WATCHED_SWARMS`
once a minute under the swarm's singleton key. On top of that, each
stall found in production or by audit has its own exit:

- A planner whose turn succeeded without deciding a reported leaf is
  told again (`PLANNER_NOT_TOLD`), up to `MAX_PLANNER_RETELLS`, then the
  leaf is flagged for a person (`planner_undecided`).
- Open leaves left when the swarm has nothing else to do are listed to
  the planner once (`openNoticedAt`); open still means "not approved",
  so they are not assigned for it.
- A planner, sub planner or resolver refused for plan limits or budget
  pauses or ends the swarm the way a worker refusal does.
- A queued run whose job was lost is sent again after ten minutes
  (`requeueStrandedRuns`, on runner.reap), and a landing stuck in
  "landing" past the job's expiry is claimed again.
- Swarm messages delivered to a planner run that failed or was
  cancelled go back to queued.
- A start over beside a failed sibling counts as in flight, and
  reactivates a failed swarm.
- A landing outcome never overrides a person who marked the leaf done or
  cancelled it meanwhile, and the queue only promotes branches still
  accepted. Every handover to failed or assigned clears `accepted`.
- A resolver whose sandbox failed before its agent started does not use
  up the conflict's one try.

The console reads the same rules: `landingRetryRefusal` decides "Retry
merge queue" on both sides (`canRetryLanding`), every retry, mark done
and cancel withdraw the task's landings first, the drawer hides what the
swarm's status refuses (`taskActionRefusal`), and an idle node or swarm
says what it waits on.

## A swarm's branches are on GitHub as soon as there is anything on them

The swarm's machine used to hold the only copy of every landed task until
the swarm finished, and a reaped machine lost them all. Now
`swarm/remote-branches.ts` pushes, through the retried `swarm.push`
queue: a worker's (or resolver's) branch when its run ends, failed runs
included, from the subject's `settle`; and after every landing, the
swarm's branch plus the landed task's branch set to the swarm's head at
that landing (`landedHeads` on the task), so task N's branch is exactly
task N-1's plus task N. A push holds a lease against the commit Bento
last pushed (`swarms.pushed_heads`, the task's `pushedHeads`) and refuses
when anything else is on the branch, and the combined publish reads the
same lease. A project with no GitHub connection or no remote is left as
it was. A machine that is gone is rebuilt from those pushes:
`remoteBranchBundles` reads a branch back as a bundle, the swarm's own
machine is made again on it (`swarmRestoreBundles`), a worker whose
swarm machine is gone starts from it, and a landing whose worker machine
is gone lands the worker's pushed branch.

A swarm's checkout is a worktree on this machine and outlives its
container, so a swarm needs neither a GitHub connection nor a remote.
Every push stamps `branch_pushed_at`.

Nothing opens a pull request when a swarm finishes. A person chooses on
the swarm's header, through `POST /api/swarms/:id/publish`: `combined`
is one pull request of the swarm's branch, `stacked` is one per landed
task, each against the task that landed before it, recorded on the task
as `pullRequests`. The route does the work in the request, after its
transaction commits, and answers with the pull requests it opened or
the reason it opened none; it once queued a job on a queue nobody had
created, and pg-boss dropped every send without a word. One publish
per swarm at a time (`swarms.publishing_since`, lapsing after ten
minutes). Pushes and `ensurePullRequest` are idempotent, so a publish
cut off midway is finished by the next click. A host branch whose
worktree was released for checkout is read from the repository's own
branch (`hostBranchSource`), never skipped as if it had no commits.
The commit a push put on GitHub is saved as the next push's lease as
soon as the push succeeds (`pushed`), not once the pull request opens:
GitHub can refuse the pull request after taking the push, and a retry
holding the older commit read Bento's own push as somebody else's.
A card keeps it in `features.pushed_heads` (branch, then repository
URL), because its `feature_pull_requests` row cannot exist before the
pull request does; the lease reads that column first and the row's
`head_sha` for cards published before it.

The pull request's description is the planner's, not the goal's. The
planner writes it before its first task (`write_pull_request_description`,
kept in `swarms.pull_request_description`, at most
`PULL_REQUEST_DESCRIPTION_MAX_CHARS`), and the body puts it in place of
the goal, which a person can paste past GitHub's 65536 character limit.
The design note follows it in the body, because the push strips
`docs/bento` from the branch and the body is the only place a reviewer
can read it. `fitPullRequestBody` cuts any body to the limit.

## A card is one conversation: its session follows it, and a held agent is let go, never waited out

Every message on a card once read as a restarted CLI: a new run, a new
sandbox boot, `--resume`. Four rules keep it one conversation.

The session follows the card. A follow-up continues the card's newest
conversation run (`latestConversationRun` in
`orchestrator/conversation-run.ts`): same agent, same CLI session,
when the tool keeps sessions and the machine that holds the session
file is not destroyed. A different agent starts fresh on purpose,
except through `/agent-<name>`, below.

The hold is thirty minutes. `liveIdleSeconds` in `@bento/core` answers
it for both drivers; `BENTO_LIVE_IDLE_SEC`, when set, is the answer
instead (`shouldHoldLiveSession`).

A held agent is released, not waited for and not stopped. For as long
as it is held the card has an active run, and one card has one agent,
so every door that needs the card asks `releaseHeldRuns`
(`orchestrator/held-run.ts`) first: a run or resume started by hand, a
rebase, a delete. It publishes a `run_control` "release", and the
holder closes the session only if it is `waiting()`, so the run ends
succeeded with its cost, artifacts and branch settled and its session
kept for the next run. An agent in the middle of a turn is "working"
and nothing is asked of it. A new door that starts work on a card
calls `releaseHeldRuns` before `startRunIfIdle`, or it answers "busy"
for half an hour.

A resumed follow-up reads as the next message. `continuedRunIds` in
`@bento/core` marks a run that answers a person in the session of the
run before it, the card routes send it as `continues` on runs and
conversation blocks, and the app draws such a run without its header
and without its boot steps (`withoutBootSteps`; the steps stay in
`run_events`, and stay on screen while the run is still coming up,
because they are then the only sign of life).

A swarm's planner follows the same rules, in its own terms.
`insertSwarmRun` gives every planner run the session of the planner run
before it (`plannerSessionToCarry` in
`orchestrator/swarm/planner-session.ts`), whichever door starts it, so
a wake is the wake message alone in a conversation the planner still
has. Only the same agent, and only a tool whose session record can be
read back (`sessionRecovery`: Claude Code and opencode today). The
executor looks for the session file before the CLI is asked to resume
it (`plannerSessionStillThere`), and a run whose session is gone has it
cleared and goes in fresh with the opening prompt. The hold is
`plannerHoldSeconds` (half an hour, `BENTO_SWARM_PLANNER_HOLD_SEC`
overriding), only while a leaf is assigned or being worked. And the
planner's drawer, which draws its runs as one transcript, leaves the
boot steps out of every run after the first.

## A project's coordinator is a card of its own kind, and its tools are shell commands

Projects mode gives long conversations in a project
(chats, which the Mac app calls workstreams) with coordinator agents that
hand work to threads. Nothing about it is a new
kind of run. Each chat's coordinator is a session card with
`features.kind = 'coordinator'`, and its runs are ordinary `role:
"stage"` runs, so the live session, the hold, resume, steering, Stop
and billing are the card's, unchanged. A thread is a plain session card
(`standalone`, no stage) with `coordinator_id` and `project_session_id`
set when a coordinator started it. What every chat shares (goal, links,
files, memory, instructions, the thread agent, the thread limit) is
`project_coordinators`, one row per project; what is one chat's own
(its card, its agent, its session's size and summary, its unattended
count) is `project_sessions`, one row per chat. Everything else lives
in `orchestrator/project-chat.ts`.

Three rules came out of building it.

The coordinator's card is nobody's card. Every list of a project's
cards filters it out with `NOT_COORDINATOR` (the board, the plain
board, Sessions, the MCP endpoint's list and search), and a new list
has to as well. It is found only through its `project_sessions` row.

A thread's agent is handed its brief, the project's standing
instructions and the reporting rule, but its transcript opens with what
the person last wrote in the chat (`personsLatestWords`), or the brief
when nobody has. That is `agent_runs.shown_prompt`, which the executor
writes in place of the prompt; a run without it shows its prompt.

The tools are HTTP, not MCP. `prepareRunMcp` attaches nothing on the
local process driver, which is the Mac app's default, and every
harness has a shell. So a coordinator's run gets `BENTO_PROJECT_URL`
and `BENTO_PROJECT_AUTH` (the second is not named TOKEN or KEY, which
Codex drops from its shell) and its prompt gives the curl command for
each of `start_thread`, `list_threads`, `read_thread`,
`message_thread` and `stop_thread` (`routes/project-tools.ts`). A thread to these commands is
what `listThreads` lists (a session card in no stage), so a session a
person moved onto the board is out of the coordinator's reach. The
project's limit (`max_threads`, 10 unless the chat's settings say
otherwise) counts threads that are working: one held open between turns
is not, and `stop_thread` on such a thread releases it rather than
claiming a stop. A local sandbox that is not the host is asked whether it
can reach the server before the prompt offers the commands
(`probeModelProxy`, the same address), and a run that cannot is told it
has none. The
bearer is the run's grant, so it dies with the run, and the route
serves a grant whose run is on a coordinator card, for that card's
project, and a session's own run for `open_pull_request` on its own
card and `save_skill` (and `tell_coordinator` and `update_todos` when a
chat started it). Every other
caller gets the same 404; a request it
understands and refuses answers 200 with words the agent can act on.
The fake agent's `SPAWN_THREAD` keyword makes that call for real, and
`project-chat.e2e.test.ts` serves the app on a socket for it.

The coordinator is told, and never polls. A thread's turn ending
(its live conversation's `onWaiting`), its run ending (`finishRun`)
and a question it asked each call `threadChanged`, and
`tellCoordinator` folds every untold thread into one message on the
card of the chat that started it (`feature_messages.source = 'thread'`), which
`sendToCard` delivers like a person's: into the live session when one
is held, as a resumed run when not. What was told is latched per
thread in `features.coordinator_told` (the event, run or question it
covered) with a compare and set, so two wakes never report one ending
twice, and `tellAllCoordinators` on `runner.reap` catches an ending
whose event was lost. A coordinator that has been woken
`MAX_UNATTENDED_TURNS` times since a person last wrote is not woken
again until one does (`personWroteToCoordinator`), so two agents
cannot spend a night answering each other. A report is data: the
prompt says so, and `read_thread` labels a thread's output the same
way.

A thread that cannot wait for its turn to end pushes the news itself:
a thread a chat started also gets `tell_coordinator` (`threadUpdate`),
for what the person or another thread must know now (main is broken,
hold the release), and the prompt says not to use it for progress.
It goes to the chat's card at once as a report (`THREAD_REPORT_LEAD`,
which the Mac app draws as "From your threads"), counts toward
`MAX_UNATTENDED_TURNS` like any wake, and past that ceiling is refused
in words so the agent puts it in its end of turn report instead. A
thread's commands (`threadTools`) are in the prompt that opens its
session. On resume they are repeated only if the preceding run had no
commands or an older `agent_runs.thread_tools_version`. The legacy
`thread_tools` flag predates `update_todos` and counts as version 1.

`save_skill` saves nothing. A skill steers every later session, and an
agent reads untrusted text, so it inserts a `skill_proposals` row
(`orchestrator/skill-proposals.ts`) that a person reviews in the
conversation, and the save route writes the text the request carries,
which is what they saw. A command added to `threadTools` raises
`THREAD_TOOLS_VERSION`.

Workstream threads use `update_todos` to record checklist snapshots in
`run_events`. Desktop draws them only in the Workstream thread view.
If the latest snapshot in a finished run predates the transcript tail,
the conversation block carries it separately as `olderTodos`. Paging
in its original event replaces the snapshot rather than duplicating it.

The chat outlives its agent session. No harness reports its context
size the same way, and several report none, so Bento estimates the
session from its own transcript (`coordinatorSessionTokens`: the
session's `run_events` at four characters a token, since
`project_sessions.session_since`). Past
`COORDINATOR_ROLLOVER_TOKENS` (`BENTO_COORDINATOR_ROLLOVER_TOKENS`
overrides, 0 turns it off) `coordinatorFollowUp` hands the next run no
session (and records nothing: the executor stamps `session_since` when
a run actually opens a session, so a start that was refused rolls over
again), and the executor gives the fresh one what a cold follow-up
gets: the coordinator's prompt, the last `COORDINATOR_CARRY_CHARS` of
the chat, and the open threads. A held coordinator is let go at the
end of the turn that filled it (`holdFor`), because a message into a
held session starts no run and so would never roll over. The
transcript says nothing about it: the person does not need to know
when a session was replaced, and the Mac app hides the line older
servers wrote. What is carried is the tail of the chat, not a summary the agent
wrote.

A project carries what its agents work toward and read: a goal and
links on `project_coordinators`, and files in `project_files` (bytes in
the artifact store, the row the authority). `orchestrator/project-context.ts`
is the one place that turns them into a prompt block and copies the
files into a workspace, beside the checkouts in `.bento-project` and
never inside one, so an agent cannot commit them. The coordinator gets
the block on every message, a thread when its session starts. A copy
that fails says so in the transcript and the run goes on without the
files. A link is fetched by the agent itself, so a page behind a sign
in does not load.

The project remembers across sessions. `project_coordinators.memory`
is notes the coordinator writes with `remember`, `read_memory` and
`write_memory` and a person edits in the chat's settings; every new
coordinator session and every new thread is given it, and a running
coordinator hears a person's edit once, on its next run
(`memory_edited_at`). Both writers compare first: `write_memory` names
the version `read_memory` printed, and a console sends the memory only
when the person edited it, with the text the edit started from
(`memoryBase`), so neither overwrites what the other wrote meanwhile. And a session about to be replaced is asked
for a summary first: past `COORDINATOR_SUMMARY_AT` (80% of the
ceiling) a held coordinator that still owes a summary is let go, the next run's preamble asks it
to call `write_summary`, and the session that replaces it starts with
that summary beside the chat's tail. The ask rides on a message that
was coming anyway, so it costs no run. A summary older than the
session it would describe is not used (`summaryOwed`, read before the
new session's start is stamped).

A project has one thread agent (`threadProfileId`, the asking chat's
coordinator when unset), and each chat one coordinator agent, switched
under its composer. The coordinator does not choose among
agents: a person once allowed it a list, and it was removed as more
setting than the choice was worth.

A person calls a chat a workstream: the Mac app's Workstreams page lists
the open project's chats from the chat route (`sessions`), each with its
own threads' counts, and a click opens one. It never lists another
project's, because the project the sidebar picked is the top level.

The consoles act on a thread with the card's own routes (message,
interrupt, cancel, answer a question, merge), since a thread is a card.
The chat route only says which thread is `asking` and on which run,
and what the project and each thread have spent (`projectUsage`: a
total is a floor when a tool printed no cost). `POST
/api/features/:id/merge` merges the card's open pull requests with the
first method the repository allows and, for a session with no agent
working that was not cancelled, finishes the card, since Bento does not
otherwise close a card whose pull request merged. A pull request closed
unmerged does not hold the finish back.

A thread opens its own pull request, and the project lists them. Bento
still does the push (`publishCard` in `orchestrator/publish-card.ts`,
which the Create PR route calls too), so no GitHub credential enters a
sandbox. Every session's run gets the same two variables as the
coordinator and one command, `open_pull_request`, for its own card; the coordinator has it for any
thread, and `list_pull_requests`. A refusal (no GitHub connection, no
commits) is words the agent can act on. `feature_pull_requests` keeps
what GitHub last said (`state`, `checks`, `mergeable`, `title`), and
`GET /api/projects/:id/chat/pull-requests` answers from those rows,
then asks GitHub about the open ones after its transaction commits
(`refreshProjectPullRequests`, at most every thirty seconds a row) and
replaces the answer if anything changed. The read is the sync because
the Mac app's local server receives no webhooks. A session whose pull
requests all merged on GitHub is finished by that refresh, as a merge
from Bento finishes it, and so is one the drawer's
`/pull-request-status` read finds merged, since a person looking at the
thread often sees the merge first. An agent held between turns is let
go first (`finishMergedSession`); one mid turn is not cut off, and the
`runner.reap` sweep (`finishMergedSessions`) finishes the session once
its turn is over, because each refresh sees a merge only once. A
finished session is not closed for good: a message to it reopens it
and starts the agent on the message, so a thread resolved by its merge
takes a follow up without a reopen button.

## Nothing is pushed unless someone asked, and a merged branch is never published again

`ensurePullRequest` returns the branch's open pull request or opens one,
so any push to a branch whose pull request merged opens a second pull
request for the same commits. Bento once pushed a card's new commits to
"its pull request" after every turn and at the end of every run. A held
session's merge released its agent, the run's end pushed, and GitHub,
with nothing open on the branch, was given a new pull request.

That automatic push is gone. A card's branch reaches GitHub two ways:
a person's Create PR, and
the agent's own `open_pull_request`, which every session's run is given
(`threadTools`), in a workstream or not, and which the agent runs again
after each later commit. Do not add a push that nobody asked for.

Both go through `publishFeatureBranches`, which asks GitHub about
the branch's recorded pull request first (`mergedPullRequests`, the
stored state when GitHub cannot be read) and refuses a merged one in
words (`mergedPullRequestRefusal`). A new publish path for a card goes
through `publishFeatureBranches` so it keeps the rule.

New work after a merge goes on a follow-up branch, and the card takes it
only once something changed. A question asked after the merge once moved
the card to a new branch, dropped its pull request, and said so, for no
change at all. So `branchForRun` checks the run out on the current base,
on the next branch name, and records only `features.follow_up_branch`:
the card keeps its branch and its merged pull request. `takeFollowUpBranch`
(`orchestrator/follow-up-branch.ts`) moves the card, with one transcript
line, when a checkout has a commit the base lacks or an edit to a tracked
file. It runs at each turn's end, at the run's end, before a publish, and
before the next run, so an interrupted run's work is found too. A
checkout still on the merged branch never counts: a squash merge leaves
that branch's commits outside the base. The idle reap takes the branch
as well, after it commits leftovers, so the save goes to the follow-up
branch. Until then a later run fast-forwards the empty branch to the
base as it is then. A session with a follow-up branch waiting is not
finished by the merge sweeps, because the person wrote after the merge.
Code that asks where new work lands uses `workBranch`; code that asks
what the card published uses `cardBranch`. The runner route takes the
branch at once,
because the server cannot look into a runner's checkout.

## `/agent-<name>` hands a conversation to a saved agent

In the Mac app's composers, `/agent-<name>` names one of the person's own
agents (`agent_command.rs`; the name is lowercased, other characters become
hyphens). In Sessions the message route takes it as `agentProfileId` and
that agent answers from then on (`switchedFollowUp` in
`orchestrator/agent-switch.ts`): the CLI session is kept on the same tool when
the model is the same or the tool resumes onto another model of the same
provider (`resumesOnModel` in `@bento/core`, mirrored by `resumes_on_model` in
the Mac app; a chat's coordinator follows the same rule when its model is
switched), and otherwise the run starts fresh on the compacted conversation,
which the composer warns about until the person turns the notice off. A held
agent is released first; one mid turn is refused, never cut off. A chat's
coordinator keeps its agent: there the message becomes a thread on the named
agent (`POST /api/projects/:id/chat/threads`, through `startThread` with a
person as the asker). A new workstream's first message may open with the
command too: `chat/start` takes `agentProfileId`, starts the thread on the rest
of the message after its transaction commits, and only then the coordinator's
turn on the message as typed, so the coordinator is never told of a thread that
does not exist; a refused thread removes the new chat and answers 409.

## A swarm's planner and workers hold a live session, and stdin is what ends a run

A run on a live adapter (Claude Code, pi) reads its prompt from stdin
and keeps reading until this side closes it; nothing in the CLI ends
the process after a result. So every run on such an adapter attaches a
conversation (`attachLiveConversation` in `orchestrator/live-session.ts`),
because the conversation is what closes stdin. A card's is
`cardConversation`; a swarm planner's and worker's come from
`orchestrator/swarm/live.ts`; every other swarm role gets
`headlessConversation`, which closes after the first finished turn.
Before this, swarm runs attached nothing, so a planner on Claude Code
sat idle after its result until the run limit. Do not add a role that
builds a live channel and attaches no conversation.

The planner stays open between turns while its swarm is running and a
leaf is assigned or being worked (`shouldHoldPlannerSession`, re-asked
after every turn, `plannerHoldSeconds` per wait, and never
past the run limit less a minute). A held planner keeps the swarm's
machine awake, which is why the hold ends by itself once there is
nobody to wait for, and why a swarm paused on a question closes its planner. The
coordinator's `deliverPlannerWake` hands the folded wake to a held
planner (`deps.liveInputs`, only while `waiting()`, so a planner mid
turn is told everything at once when it finishes) and reports it as
`plannerToldLiveId`, never as `plannerRunId`: the tick enqueues
`plannerRunId` for the run workers, and enqueueing a run that is
already executing starts a second agent. That turn is paid for like a
new run, so it is refused for the same reasons first
(`swarmComputeRefusal`, the plan's hours then the budget); refused, the
held planner is closed and the refusal pauses or ends the swarm as a
refused run would. The wake is written to the planner only after the
tick's transaction commits, and a write the session can no longer take
puts the messages, latches and handover lines back (`undoLiveWake`), so
the planner never hears news the rows do not say it was told. The
hold's `onWaiting` enqueues a tick, so a report that arrived during the
turn is delivered the moment the turn ends; it is best effort, because
a throw there would fail a healthy planner run, and the watchdog's
minute tick covers it. Everything a planner is
told is still keyed by run id (`plannerToldBy`, `swarm_messages.run_id`),
so a leaf told to a held planner that then finished its turn undecided
is re-told only once that run ends, which the hold bounds.

A worker is never held: its run's end is what hands its report to the
planner. It is live so a message on its node reaches it while it works
(the swarm message route writes into `ctx.liveInputs` for the task's
`assignedRunId`, queued behind the current turn by the adapter, and
answers `live: true`); a worker nobody can reach now is handed the
message in the next agent's prompt (`takeNodeMessages`), as before.
Node messages follow the card lifecycle: claimed and bound to the run
in one statement (`claimNodeMessages`), so none is ever sent to nobody,
sent while a run holds them,
delivered on that run's next result (`confirmSwarmMessagesDelivered`),
and back to queued when the run ends without one
(`requeueUndeliveredNodeMessages`). A planner's unread messages are put
back by the coordinator instead, which reads how the run ended to decide
whether they wake another planner.

Both are on for every swarm run.

## A live session is a line per message or a protocol, and a reattach never decides again

`LiveSession` has two shapes. A tool that reads one JSON line per user
message and answers nothing declares `encodeMessage` (the fake agent
does). Codex (`codex app-server`) and opencode (`opencode acp`) are
JSON-RPC servers on stdio: a turn names a thread or session id the
process handed out, and the process sends requests of its own that
wait for an answer. Claude Code's and pi's messages are lines too, but
Claude Code's control protocol and pi's extension dialogs need
replies, so they are protocols as well. pi sends every message after
the first as a `prompt` with `streamingBehavior: "steer"`, which steers
a running turn and starts one on an idle agent; a bare `steer` to an
idle pi is queued and starts nothing. Those adapters return a
`LiveProtocol` from `connect`, which sees every stdout line before it
is parsed (`runAgent`'s `readLine`), writes the replies, and holds a
message until its handshake answers (`held` counts toward the quiet
check before stdin closes). The executor and the live conversation
only ever see `openLiveWire`, so neither knows which shape it is
feeding. Every request from the process gets an answer, even "not
implemented", because an unanswered one stalls the agent until the run
limit. What each protocol relies on was verified against the real CLI
and is written at the top of `codex-app-server.ts` and
`opencode-acp.ts`, and `claude-code-live.ts`; `live-cli.e2e.test.ts`
drives all three binaries against stand-in model servers
(`BENTO_LIVE_CLI_E2E=1`, off by default).

Whether a run goes live depends on the tool, the driver and the
profile's arguments, and a deploy can change the answer, so the run
records it as the agent is exec'd (`agent_runs.live_session`), and a
reattach reads the record instead of asking again: a one-shot process
fed JSON, or a live one left waiting on a stdin nobody closes, is what
deciding twice would cost. A run from before the record went live only
on a tool that was live then; Codex and opencode, whose live modes came
with it, say so with `liveSinceRecord`.

## An interrupt ends a turn, not a run, and an agent's question is a row

An interrupt (`LiveProtocol.interrupt`) ends the current turn and
leaves the process up: Claude Code's is a control request, Codex's
`turn/interrupt` (naming the running turn, whose id arrives in
`turn/started`), opencode's a `session/cancel` notification, pi's the
`abort` command (sent only between `agent_start` and `agent_end`,
since an abort with nothing running ends nothing). Each
protocol marks the turn's end `interrupted`, and the live
conversation holds the session open for `holdAfterInterrupt` instead of
reading the failed turn as the run's end, so the next message
continues the same session. The interrupt route reaches the run the way every door
does: the local handle if this process holds it, else a `run_control`
"interrupt" on the bus (`requestRunInterrupt`), and answers with what
happened (`InterruptOutcome`, or "requested" when another process holds
the run), so a Stop on an agent that is already waiting says nothing
was stopped. Only an adapter whose `live.interrupts` is set offers it,
only on a run recorded as live, and only on a card's stage run: a
swarm's agent has nobody waiting to say what to do instead, and a judge
or a rebase is ended by Stop rather than paused.
The console has no separate interrupt button, and on such a run Stop
never ends the run: it interrupts while a turn runs and rests while the
agent waits (`stop-action.ts`). Which of the two it is comes from the
process holding the run, which announces each change on the bus
(`run_turn`, replicated and kept like a draft, forwarded on the run's
stream); the transcript is read only until a viewer has heard it,
because it cannot tell. Claude Code ends a turn and then takes what was
sent during it as one more turn (verified on the real CLI, which opens
every turn with a system init line), so `LiveProtocol.working` says
another turn is due, and the live conversation neither holds the
process nor reports waiting until that turn's result. A protocol answers an interrupt with
lines to write now, an empty list when a turn was asked for and has
not announced itself yet (it sends the interrupt from `read` as the
turn starts, or for opencode right behind the prompt the handshake
held, which opencode answers with an internal error that is read as the
stop), or null when it can name no turn. Only that last case,
a turn that started before this process attached, stops the run
instead (`interruptOrStop`), because the work would otherwise carry on
with no way to stop it. Claude Code's turn reads as interrupted only
when it ends with the interrupt's own `error_during_execution`, so a
turn that failed for its own reason is never reported as the person's
stop. An interrupted run that then hears nothing for
the idle window closes as cancelled, not failed
(`STOPPED_AFTER_INTERRUPT_MESSAGE`), but only after everything a
finished run does (its cost and tokens recorded, its artifacts
captured, its branch published: `finishRun` with `stopped`), because
the turns before the interrupt did real work. The person stopped the
work, so the card neither fails nor advances, and the next message
continues the recorded session in a new run. A turn
that was interrupted and then followed by another does not fail the
run: an adapter's `extractOutcome` must not count it (opencode's
counted any failed turn, and did until the real CLI e2e said so).

A question arrives as a request the agent blocks on, which each
protocol turns into a `LiveAsk`: Claude Code's AskUserQuestion (behind
`--permission-prompt-tool stdio`) as a `can_use_tool` control request,
Codex's `request_user_input` (behind the under-development
`default_mode_request_user_input` feature outside Plan mode) as an
`item/tool/requestUserInput` request, and pi's as an extension dialog
from `ask_user`, a tool Bento ships as a pi extension because pi has
none (`pi-live.ts`: written to pi's global extensions folder, since `-e`
does not expand `~`, and registered only when the run sets
`BENTO_PI_ASK_USER`). opencode has a question tool, but `opencode acp`
drops `question.asked`, so it is not offered there. It is recorded in `run_questions` (idempotent on
the agent's request id, so a reattach does not ask twice), a person
answers it through `POST /api/runs/:id/questions/:questionId/answer`,
which checks the choice against what was asked (`answersFor`) and
stores the exact text the agent will read, and the holder is nudged.
Its `pump` claims answers before messages, in one UPDATE that marks
them delivered, and puts them back if the write fails. An answer is
built from the stored request id and tool input alone, so a server
that adopted the run can answer a question its predecessor saw. The
agent withdrawing a question (`control_cancel_request`,
`serverRequest/resolved`), the end of the turn it was asked in (pi
resolves an aborted dialog and says nothing), or the run's stream
ending withdraws its rows, each after any insert still in flight. `askUser` turns the tool on only
for a card stage run started fresh, because a person is there to
answer; everywhere else the tool stays off, and a question that
arrives anyway is declined with `NOBODY_TO_ASK` rather than left to
stall the agent until the run limit.

## A run belongs to one process, by lease, and requests to it travel over the bus

A run's agent stream, abort handle and stdin live in exactly one
server process. A second process on the same database used to reattach on boot to every server run that said
"running", including the ones the first machine was still driving:
two loops on one agent, two writers on one transcript. And every door
that reaches into a run (the cancel routes, a message into a live
session, the stalled reaper) looked only in its own memory, so a Stop
that landed on the other machine changed the row and reached no agent.

`orchestrator/run-ownership.ts` is the rule. Each process mints an id
at boot (`instanceId`). The queue claim
in `executeRun` writes `agent_runs.owner_id` in the same compare and
set, and the process renews `owner_heartbeat_at` for every run it
holds every `RUN_HEARTBEAT_MS`, in one statement, only while it holds
any. A run whose heartbeat is older than `RUN_LEASE_MS` is nobody's:
`adoptOrphanedRuns` (boot, the `runner.reap` schedule, a second pass
one lease after boot, and a `released` control) takes it with a compare
and set on the stale lease, so two servers sweeping at once split the
orphans, and then follows the agent into its sandbox exactly as a boot
always has. It never takes a run this process already holds, however
stale the row looks: a heartbeat that fell behind is refreshed by the
next one, and adopting it would put a second loop on a live agent. And
the run worker releases a run only when its own invocation claimed it,
because pg-boss retries an expired job while the agent is still
working, and that retry returns from `executeRun` at once. A process that finds its lease taken disowns the run: it
keeps consuming the stream (closing it could end the agent's exec
session under the new owner) but writes nothing and ends nothing, the
way a draining process treats all of its runs. `yielded(ctx, runId)`
is that check, and every terminal path and transcript write asks it.
`appendRunEvent` also carries the guard inside the insert, so a write
racing the heartbeat is refused by the database rather than landing
beside the new owner's, and a live session's hold timer asks
`confirmRunOwnership` before it closes stdin, because a machine that
resumes from a suspend fires that timer before its heartbeat has
noticed the run was adopted. Shutdown calls `releaseOwnedRuns` before the
pool closes, which clears the columns and announces each run, so the
successor adopts at once instead of waiting out a lease.

Anything that needs the process holding a run publishes a
`run_control` on the event bus (`events.ts`, replicated by `pg-bus.ts`
like every other bus event): `requestRunAbort` for a cancel, `nudgeRun`
after a message row commits, `released` from a shutdown. Every process
hears it; the one with the run in memory acts (`handleRunControl`, in
`registerJobs`); the rest ignore it. So: never call
`ctx.running.get(id)?.abort()` or `ctx.liveInputs.get(id)?.deliver()`
as the only way to reach a run. Try the local handle if you like, then
publish. The wire carries ids, never message text: the row is the
message, and the holder claims it through its live session's `pump`.
The two-server test is `run-ownership.e2e.test.ts`.

Read the slot count through `runSlots` in `env.ts`, never
`BENTO_MAX_CONCURRENT_RUNS` directly. A slot is a worker of `run.execute`, and
a run gives it back when its agent first waits for a message
(`untilDoneOrWaiting`), so held agents never keep a queued run waiting. A held
agent that is spoken to again works without a slot: the limit bounds what
starts, not what is resumed in place. `enqueueRun` publishes a `queued`
control so another process's pollers wake for a run this one queued.
`BENTO_DIRECT_DATABASE_URL` carries the LISTEN connection and the
migration lock when `DATABASE_URL` is a transaction mode pooler. The
card conversation route returns each run's last
`CONVERSATION_EVENTS_PER_RUN` events and the runs route pages the rest
(`/events/before`).

The swarm coordinator follows the same rule. A tick that finds news
for a planner held open between turns on another live process (the
planner run's owner has a fresh lease and is not in this process's
`liveInputs`) returns `plannerHeldElsewhereId`, and `tickSwarm`
publishes a `tick` control; the holder runs the tick itself, where the
session is, and the row lock at the top of `runTick` keeps the two
ticks in order. A held planner refused another turn is closed the same
way (`close`). A planner whose owner's lease has lapsed is nobody's, and
its news waits for the run to end or be adopted, as before.

## Starting a run goes through startRunIfIdle, never a bare insert

One card, one agent. Every door that starts a run (the runs route
and resume) calls `startRunIfIdle` in `apps/server/src/orchestrator/start-run.ts`,
which locks the feature row and refuses when a run is already queued,
starting, or running. A bare `insert(agentRuns)` reopens the bug where
a double click put two agents on the same branch. Routes answer "busy"
with 409 and `CARD_BUSY`.

The run then goes to the queue through `enqueueRun` in
`apps/server/src/orchestrator/queue.ts`, not a bare
`boss.send("run.execute")`. The `run.execute` workers poll every
thirty seconds, because one worker per slot polling every two seconds
kept the database busy around the clock; `enqueueRun`
wakes them, so a run queued in-process still starts at once. A bare
send works, and waits for the next poll.

## A planner that never finished its turn never read its news

A leaf's report or failure is handed to the planner once, latched by
`plannerToldAt` in its flags. The wake also records `plannerToldBy`,
the planner run it went to, and `PLANNER_NOT_TOLD` in
`orchestrator/swarm/planner-news.ts` reads a leaf as not told again
once that run failed or was cancelled, unless the leaf was accepted,
marked done, or landed meanwhile. At most `MAX_PLANNER_RETELLS` times
per piece of news, counted as `plannerRetells` and cleared with the
latch, so a planner that fails every time is not woken forever. A
cancelled planner's news never starts a planner by itself (a person
who stopped it chose to): it rides along with the next wake. A planner
restarted after a sandbox failure reruns the same prompt, so it takes
over the leaves the failed run was told about. Before this, a planner that was
handed a report and then died (stranded, restarted, stopped) left the
leaf "working" with its report forever: every later tick read it as
told, and the swarm never moved. The rule lives in the filter, not in
each path that ends a run, so a new terminal path cannot forget it.

Each handover is written to the leaf's own log as `review_requested`
with the planner's run id, and a handover lost this way as
`review_interrupted`, so the node drawer shows a worker waiting on a
planner rather than a worker nobody is looking at.

A server run whose handler hangs in its sandbox before the agent says
anything is closed by `reapStalledRuns` in `run-executor.ts`, on the
existing `runner.reap` schedule, after `STALLED_RUN_MIN` minutes with
no transcript line. It closes them as the sandbox's fault with
`SANDBOX_STALLED_AGENT_PREFIX`, which is on the infra failure list, so
the run is not billed and the coordinator restarts it like any run whose sandbox failed first. A
handler that comes back after its run was closed stops at the compare
and set that moves the run to running, just before the agent is
exec'd. Nothing else ends it: pg-boss expires the
`run.execute` job after fifteen minutes but cannot stop the promise,
and the retry's early return on a run that is not queued is what stops
a long agent from being started twice, so it must stay a no-op. Only
runs whose agent never produced an event are reaped (the executor's
own system lines and the prompt it writes as a user line do not
count); an agent that started and went quiet is usually running a long
command. A text-mode agent (dsh) says nothing until it exits, so once
`agentStartedAt` is stamped (as it is exec'd) it is never reaped.

## An agent's usage limit pauses a swarm until the reset, and nothing is retried into it

A local swarm hit Claude's session limit: the planner was started
nine times in two minutes, three leaves were handed to the planner as
failures, and after the reset nothing moved until a person wrote.
`orchestrator/usage-limit.ts` recognises the CLI's sentence ("You've
hit your session limit · resets 7:30pm (UTC)", Codex's "try again in
...") only at the start of the error, which is the CLI's own result
text: a run's error can carry the agent's stderr after another
opening, and an agent must not be able to print its way to an endless
retry. A limited run is still billed for the work it did, because the
session carries on from it after the reset. The coordinator puts a limited node, or a limited resolver's
conflict, back without failing it, and `holdForUsageLimit` pauses the
swarm (`pausedReason` "usage_limit", `pausedUntil` at the reset,
`pausedFrom` the status it interrupted) before anything is started in
that tick. The watchdog ticks it every minute; the first tick past the
reset restores `pausedFrom`, the spawn step puts agents back, and
`restartInterruptedPlanner` replays a limited planner's prompt with
whatever people sent during the pause. `pausedUntil` stays set as the
line between limit failures already handled and new ones, and Resume
moves it to that moment, which overrides the reset. No wait is shorter
than `USAGE_LIMIT_MIN_WAIT_MS`, and a node, a conflict's resolvers, or
the planner waits out at most `MAX_USAGE_LIMIT_WAITS` limits in a row.

The same incident had two more causes that hold without any limit.
The Docker driver's `attach` required a session key, and the leftover
agent check (`stopLeftoverAgent`) asks by command alone, so every
swarm run in a reused Docker machine was refused as "an agent from an
earlier run is still running". Docker now answers a keyless attach
from its durable runners that are still alive (`LIVE_DURABLE_FINDER`). And node
messages taken into a run that never reached its agent, failed on its
sandbox, or hit a limit were lost; `requeueUndeliveredNodeMessages`
gives them back.

## A stop ends the stream itself, and a run outlives its machine by minutes at most

A local swarm planner sat "running" for fifteen hours, past its 120
minute limit, while three finished workers waited for it: OrbStack's
VM froze on a full disk and later restarted, and nothing ended the
run. The Docker driver's durable stream stopped a run by writing an
exit record into the container for its reader to deliver, so a
daemon that did not answer, or a container that was gone, meant the
reader waited forever, and the timeout, Stop, and the watchdog all
waited with it.

So in `packages/sandbox/src/docker.ts` every Docker API call has a
deadline (`withDeadline`), a stop that cannot deliver its record
aborts the reader and reports the reason as the run's exit, and a
reader that goes quiet asks the driver whether the container is still
up (`running`, false only when Docker answered "stopped" or "gone").
On the server, `reapRunsWithStoppedSandbox` (on `runner.reap`) asks
the same of every running server run that has been quiet for
`QUIET_RUN_CHECK_MIN`, closes one whose machine is down the way a
restart closes a run whose agent had started, and aborts whatever loop
still holds it. A lookup that errors closes nothing. A new driver
should implement `running` for the same reason. Either way the run
record opens with `SANDBOX_STOPPED_AGENT_PREFIX`, which is on the
infra failure list, and is closed as the sandbox's fault: the machine
failed, not the agent, so the run is not counted as the work's and a swarm's coordinator starts the run again the way it does
after any sandbox failure.

## A harness's models come from its own CLI, once a day

The catalog trails releases, and a model a CLI already serves could not
be picked. So, as T3 Code and Paseo do, a server on the local
process driver asks the CLI (`apps/server/src/agent-models.ts`,
`GET /api/catalog/models/:cli`), because only there is the CLI it asks
the one a run gets:
Claude Code's control protocol answers `initialize` with its models,
Codex's app server answers `model/list`, opencode and pi print theirs.
Each answer replaces the catalog's list for the providers the CLI named;
the ones Bento routes a tool to (OpenRouter, Ollama, Gateway) keep the
catalog's. Cursor, pool, dsh, Antigravity, Muse and fx have no listing
we could verify and are the catalog alone, as is every tool under
Docker (the image's CLI, not the host's). A list
is kept a day per process and merged into the catalog as it is served;
a failed ask keeps the last good list and asks again after ten minutes. A new
lister must be checked against the real CLI first, as these were.

A typed model the harness cannot run is refused by `checkAgentPairing`,
which also reads a bare id's family (`gpt-`, `claude-`, `gemini-`) for a
model newer than the catalog, so `gpt-6.2` on Claude Code is refused
before a sandbox starts. The pickers do not offer it at all.

## Queue workers poll slowly on purpose

pg-boss has no push, so every idle worker costs a query per poll. The
default interval is ten seconds (`QUEUE_POLL_SECONDS`) and the run
workers use thirty. Before that, the server issued about seventeen
transactions a second on an empty queue. Give a new queue the faster
`INTERACTIVE_POLL_SECONDS` (two seconds) only when a person is
waiting on its jobs and one worker covers it. Today that is
`linear.inbound`, `linear.create-issue`, `linear.outbound`, and the
swarm coordinator's tick queue.

## Postgres connections come from createPool, and outlive a suspend

Every pool is built by `createPool` in `packages/db/src/client.ts`, and
pg-boss gets one through `pgBossDatabase` rather than a connection
string. A bare `new pg.Pool(...)` has none of what that factory adds:
keepalive, short idle and lifetime limits, a query timeout, and a check
that retires idle clients after the process was frozen.

The last one is there because a machine that sleeps (a laptop with its
lid closed, a suspended VM) resumes with every pooled socket still
established locally and long dropped by the database. The kernel does
not know, the idle timer did not run, and a query written to that
socket hangs until TCP gives up, about fifteen minutes, then fails with
`read ETIMEDOUT`. The queue pool, which polls until the instant the
machine sleeps, is the one that hits it.

The freeze check reads the wall clock, which can lag for seconds after
a resume, so a poll in that window still draws a dead socket. So a
query that times out retires the pool's other idle clients, and
`pgBossDatabase` gives the statements pg-boss runs on a timer (fetch,
the version row leases, the clock read) a ten second timeout and one
retry (`pg-boss-poll.ts`). Retry only a statement that is harmless to
run twice.

A dedicated `pg.Client` (the LISTEN connection in `pg-bus.ts`) is
outside this and has to handle its own reconnect.

## A subscription connection's tokens never enter a sandbox

`agent_accounts` and `agent_account_logins` hold a person's Claude,
ChatGPT or OpenCode Go connection. Their secrets never enter a sandbox.
A run pins `personal_account_id` when queued, and the model proxy checks
that id and `started_by` on every request, with no credential cache.
Refresh takes a row lock so two processes cannot rotate the same token
twice. Reconnect replaces the row id, which must not revive old grants.
The native-looking tokens Pi receives contain only the opaque Bento run
token and a placeholder account id, never a vendor credential. The proxy
unwraps these before normal grant authentication.

opencode prefers a login of its own to any key it is handed (auth.json in
1.x, a Console login in its database in 2.x), so a connected OpenCode
account's run names its key in the config and keeps its sessions in a
database of its own (`personalSessionEnv`, `OPENCODE_DB`), which every
command that reads a session back is given too.

Queueing and execution use `personalEndpointRedirected` for the same
provider-specific endpoint decision, including process environment
overrides. Automatic lost-session retries preserve `started_by` and the
original `personal_account_id`, including null; they must never select
a new connection or silently change to API-key billing.

## Saved keys are pinned to the run that uses them

A model key saved in Settings is a `user_secrets` row; `secrets` holds
the GitHub token and keys saved before that table existed. A run pins
`personal_credential_ids` at queue time, with null entries for absent
endpoint/key partners so a key never goes to an endpoint saved
elsewhere. Custom-provider bindings also pin the endpoint. Retries keep
these bindings. `credentialRows` is shared by execution and the model
proxy. Deleting and recreating a key must not revive an old grant.

`resolveAgentEnv` reads the saved keys first and the process
environment when there is none, because the server's one user owns
both.

## Provider keys reach a Docker sandbox only as run tokens

On Docker a provider key an
adapter can send through the model proxy never enters the sandbox. `proxyModelCredentials`
(`orchestrator/model-proxy-env.ts`) replaces each one, under its own
name, with the run's grant token (the MCP gateway's `bmg_` grant, one
row and one token per run, its `model_credentials` naming the secrets
the proxy may read), and points the provider's base URL variable at
`/api/model-proxy/<provider>`. The route (`routes/model-proxy.ts`)
checks the token, decrypts the run's selected key, and sends the
request on with that key in place of the token, to the base URL
saved for it or the provider's own host. Nothing in the request
names the host. Why: resolveAgentEnv used to put the decrypted keys in
the sandbox, and an agent can read anything its sandbox can, so one
prompt injection walked off with keys that outlive every run. A token
dies with its run.

So a new adapter takes its base URLs from `credentials` (never a
hardcoded constant) and lists its keys in `modelProxy`; a key it does
not list still reaches the sandbox, which should be a choice with a
reason written beside it (fx, Muse and Cursor have no base URL to
point). Check what the real CLI sends before listing a key: the path
it appends to the base URL and the header the key rides in
(`model-proxy-cli.e2e.test.ts` drives Claude Code, Codex, pi and
opencode through the real route to every provider each can use). Codex
opens each turn with a WebSocket upgrade and falls back to HTTP only on
a 426, which is why the route answers upgrades that way.

One provider table, `MODEL_PROVIDERS` in `packages/core`
(`model-providers.ts`), serves the proxy and the adapters: opencode and pi keep only their own CLI's provider ids,
keyed by the shared entry, whose base URL variable they read. Each entry lists the inference
endpoints the proxy will call with the key (`endpoints`: completions,
token counting, model listings), matched on the path the CLI sent after
`/api/model-proxy/<provider>`; anything else (files, fine tuning,
admin) is the same 404 as every refusal. A new path
a CLI needs goes into that list, after the real CLI was seen sending
it.

A token serves only while its run is queued, starting or running:
`resolveGrant` joins the run and checks its status in the same query,
for the MCP gateway and the proxy alike. Many paths end a run with a
bare update and never call `revokeRunGrant`, so the status is the rule
and revocation the record. The proxy caches each token's grant and
decrypted keys per process for five minutes
(`mcp/model-proxy-cache.ts`), so a run's calls after its first read
nothing. The database announces every change that must end an entry
early: triggers on `agent_runs` (a run leaving the active statuses)
and `mcp_run_grants` (revoked, re-minted, stamped or cleared, extended,
deleted) publish `grant_changed` with the run id onto the bus channel
(migration 0068), so every process evicts, whichever path wrote the
row. Do not replace that with a publish from each terminal path: the
paths that forgot to revoke are the reason it is in the database. A
key the provider answers 401 or 403 is read again on the next call, so
a rotated key takes effect at once.

MCP joins the proxy's grant (`prepareRunMcp` takes the token) rather
than minting a second one, because a second mint replaces the token the
sandbox's environment holds; a reattach extends the grant for either
use.

The proxy is on unless `BENTO_MODEL_PROXY` is "false" (the
launcher's "Model proxy" box). Read
it only through `modelProxyEnabled` in `env.ts`. Three
rules, all in `planModelProxy` and `proxyModelCredentials`:

- The local process driver is never proxied: its agent is the user, on
  the host, and reads the environment and files the key came from.
- A run asks its sandbox to reach the proxy's readiness route
  (`GET /api/model-proxy`, `probeModelProxy`: one curl or wget, three
  seconds) before any key is swapped, once per run, and keeps its raw
  keys with one transcript sentence (`MODEL_PROXY_UNREACHABLE_NOTE`)
  when it cannot. A local server binds 127.0.0.1, which Docker Desktop
  and OrbStack forward `host.docker.internal` to and Linux Docker does
  not, and the proxy must never be what leaves a local run without its
  model. Do not widen the bind address to make the probe pass.
- A saved base URL that names this machine (`namesThisMachine`:
  loopback, `host.docker.internal`) is not proxied, because it is a
  different machine inside the sandbox than it is to the server. Any
  other base URL, plain http and private included, is proxied.

The proxy reads a key the way `resolveAgentEnv` does
(`localEnvironmentFor` in `routes/model-proxy.ts`): a stored secret
wins, and the process environment stands in when there is none or it
cannot be decrypted.

Fault follows whose failure it was. When the proxy itself fails (a
lookup, a decryption, an exception in its own code) it stamps
`mcp_run_grants.proxy_failed_at`, and `finishRun` reads that stamp to
close a failed run as Bento's fault, never the agent's error text. The
next request the provider answers (any status) clears the stamp, so one
early failure the agent retried past is not blamed on Bento for a
failure of its own. A provider the proxy cannot reach, or that does not
answer in time, is the provider's failure: a retryable 502
(`x-should-retry`), no stamp, and counted like any provider outage.
Login tokens, Cursor, custom providers and Ollama keep their own paths.

## Only large features go behind beta features

A large feature, one on the scale of Bento Swarm, goes behind beta
features while it is unfinished. Everything else ships to everyone: a
new capability for an existing agent, a new control on an existing
screen, an endpoint that serves one. Do not gate a change because it is
new. When it is unclear whether a feature is large enough, ask rather
than gate it by default.

Beta is the startup flag `BENTO_BETA_FEATURES`, which the desktop app
sets from the launcher's "Try beta and experimental features" box.
Nothing in the database counts, so it changes only by restarting
Bento, which the launcher does when Start is pressed with the box
changed while it runs. `hasBetaFeatures(ctx)` in `feature-flags.ts` is
the one place that decides. A beta endpoint answers 404 through
`getBetaTester` when beta is off, the same convention as the access
helpers.

## Every desktop window has its own desk, and a handler enters its window first

The desktop app (`apps/desktop`) opens more than one window (File, New Window), and Rune gives
every window the same `State`. What one window shows (its page, project, selection, composers,
toasts and page state) is a `Desk`; `State` derefs to the current one, and `State::enter` makes a
window's desk current. Each window's view enters first (`window_view`), and so does every input
event (`on_window_event`), key, focus change and menu action (the last focused window's). A
handler that no input event comes before, such as `on_layout_tx` or `on_mount`, must call
`s.enter_window(tx)` before it touches a desk, or it writes into whichever window drew last.
Work started from a window answers there: a clone of the bus is pinned to the window current as
it is made, `data::drain` enters each message's window, and a closed window's answers are dropped
unless the whole app waits on them (`Msg::app_wide`). Streams are held per window in `Conn`. What
is the same in every window (the server, projects, settings, updates, onboarding, backdrop)
stays on `State` itself. A periodic step for every window goes in `poll`'s `each_window`.

## Agents reach a browser one conversation at a time, and Bento's own is drawn by the app

`features.browser` says which browser a card's agents may use: null, `bento`
or `own`. Its agent gets an MCP server for it only then
(`orchestrator/browser-access.ts`), and only on the local process driver for
`own`, because a sandbox cannot reach the person's browser.

`bento` is the desktop app's browser panel. The server holds no browser: its
tools (`browser/tools.ts`) ask the newest app connected to
`GET /api/browser/requests` and wait for its answer (`browser/host.ts`), and
the app works a tab of that conversation's own (`browser/agent.rs`). Page
text is untrusted, and `read` says so to the agent. Only http and https
addresses open, on both sides. A screenshot is left out of the transcript row
(`withoutPictures`), because rows are read back whole.

The panel takes the side pane's place, so a window never has more than three
panels: Sessions gives up its list while a conversation and the browser are
both open, and Settings its list of sections. A press that shows something in
the side pane calls `browser::uncover` first, or nothing seems to happen. An
agent's tools are fixed when it starts, so one whose browser setting changed
hears no further message (`goesOn`): it ends with its turn and the message
starts the next run. Pages are WebKit's and exist on macOS only (`web_view/mac.rs`);
elsewhere `browsing.supported` is false, the globe is hidden and links open in
the person's browser. A new link goes through `browser::open_link`, which follows the person's
choice in Settings, Browser (`Host::links_outside`); a sign in
or an extension page goes through `open_outside`. Rune's view swallows the
responder commands WebKit offers around a key a page did not use, so a page sits in a
`PageShell`, without which no ⌘ key (copy, paste) reaches the menus. Cookies are imported by the
app when the person asks, and never through the server, so no agent can ask.

## Verify against something real before calling it done

Type checks and green tests have repeatedly agreed with each other while
the feature did not work:

- `window.fetch` stored unbound threw on every browser request.
- Local mode would not boot, because a derived key came out below the
  minimum length and no test exercised startup.
- A sandbox that failed to install one agent CLI kept a marker saying it
  had, so every later provision skipped the install and every run of
  that agent died at spawn. Every test agreed, because they all ran
  against stubs, and a stub is never unreachable.

For anything user-facing, run it: run
the desktop app against a live server, read the rows back out of Postgres.

## Copy

No em dashes or en dashes in user-facing text, and no hyphen-as-pause.
Use separate sentences, commas, colons, or parentheses. This applies to
UI strings, error messages, and documentation.

## Code comments

Write a comment only when it is necessary: a reason the code cannot
show, a workaround, a safety or ordering constraint. Do not restate
what the code does, and do not narrate history or the incident that
led to a change (that belongs in the commit message or this file).

Keep a necessary comment concise: usually one or two lines, stating
the constraint and why. When you touch code, remove or shorten nearby
comments that no longer meet this bar.

## Cursor Cloud specific instructions

The development workflow is in
[docs/development.md](./docs/development.md). The update script runs `pnpm
install` on startup, so only the notes below are non-obvious.

Postgres is installed on the VM (a Postgres 16 cluster listening on port
5439, which matches the `DATABASE_URL` default in `apps/server/src/env.ts`
and the docker-compose port the test suites fall back to). It does not
start on boot in this environment, so start it once per session before
running the server or tests:

```bash
sudo pg_ctlcluster 16 main start   # or: sudo service postgresql start
```

The role is `postgres`/`postgres` and the database is `app`. Schema
migrations are already applied to that database; run `pnpm db:migrate`
after pulling new migration files.

Run the server with `pnpm dev` (turbo). The API serves on 4400.

Docker is not installed, so `BENTO_SANDBOX_DRIVER` stays at its `docker`
default and starting an agent run cannot complete (a run needs a sandbox
and agent API credentials, neither of which is present). Turbo runs the
`dev` task in strict env mode and does not pass shell variables through
to it, so exporting `BENTO_SANDBOX_DRIVER` before `pnpm dev` has no
effect. Everything that does not spawn an agent (projects, cards, stages,
the board, SSE updates) works without Docker or credentials.

Creating a project requires a repository path that points at a git
checkout on disk, such as `/workspace`.

Tests need `DATABASE_URL` because turbo passes only that variable through
to the `test` task:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5439/app pnpm test
```

`pnpm lint` is a no-op: no package defines a `lint` script. `pnpm
typecheck` is the static check that runs.

## A view is read, never run, and only a message that holds one pays for it

An agent's Markdown may hold a fenced `view` block: tags from a closed
catalog that the desktop app draws as native parts (cards, tabs,
figures). `apps/desktop/crates/bento-view` reads the block and knows
every tag and attribute; `bento-app`'s `view` module draws what was
read. There is no HTML and no script in it, so the artifact rule holds
without a sandbox. A tag with no part of its own yet draws its words
(`plain`), and a block past a limit stays the code block it is.

Attaching a fence renderer turns off the kit's cache of the whole
message, so `view::prose` and `view::draft` attach one only when the
text has a `view` fence. What a person opened or picked lives in the
window's desk (`Desk::views`), keyed by the part's place: what the
message says before its first view block, the block's index and first
line, and the path to the part. A draft has all of those as soon as the
block starts, so a tab picked while a message streams stays picked when
it finishes. A new part that keeps state takes its place from `draw`,
never from a key of its own.

A view can hold values a person changes. `State` declares them, a
`Slider`, `Toggle` or `Select` is bound to one, and an attribute in
braces is an expression over them (`bento-view`'s `expr`: arithmetic,
comparisons, a choice between two values and a fixed few functions, with
no loops and nothing to call, so it always ends). `state::settle` works
every expression out and hands the drawing a tree with no expression
left in it, so a part never evaluates anything; one that cannot be
worked out stays as written and `check_view` says why. What a person
set lives in `Desk::views` by the block's place (`Shown::set_value`),
never in the tree, and `as_markdown` writes a view as it starts.

A view outside a conversation is drawn by `view::document` (a Markdown
artifact, a thread's report to its coordinator): read, never answered,
with no home to press from. An `Image` names a file in the card's
repositories and is fetched through `GET /api/features/:id/image`
(`media::card_picture`), which serves only a PNG, JPEG, GIF or WebP it
recognises by its bytes, under the file route's checks; without a card
it stays the file's name. GitHub draws no view, so every pull request
body and comment Bento writes goes through `viewsAsMarkdown`
(`bento-view`'s `as_markdown`, in the same WebAssembly build). An HTML
artifact opens at `/api/artifacts/:id/preview`, the server's sandboxed
page, in Bento's browser where there is one.

A part that does something says where it is drawn. `view::prose` takes
the conversation's `Home` (the open session, the side pane's card, or
`Elsewhere` for a swarm's drawer), and a press resolves the card from
it then, so a view in a drawer nobody answers from has nothing to
press. A `Choice` sends its words as the person's own message through
`view::answer`, which leaves the composer and its attachments alone and
marks nothing itself. Which choice was picked, and whether a message can
still be answered, is read from the conversation (`Home::turn`: the
person's next message after it), so it is the same after a restart and
never kept in the desk. `Open` shows a file in the reader (`reader.rs`),
which takes the side pane's place before the browser does
(`Desk::covered`) and reads through `GET /api/features/:id/file`: text
only, inside the card's own repositories, answered as JSON. A sandbox
can write its workspace, so that route refuses a checkout that is a
link and a file that moved while it was read, and the branch stands in
only once the checkout is gone. Do not read a path an agent wrote from
the app's own disk, and do not hand one to the app that opens it: the
reader shows where the file is instead. A view in the reader is read,
not answered, because the conversation behind it can change.

Agents learn views from the server, and the app's reader is the only
judge of one. A run on a card gets one paragraph (`replyShapeLine` in
`apps/server/src/views/teach.ts`) and the reference, `docs/views.md`,
written beside its checkouts in `.bento-views`. A run that holds the
project's commands also gets `check_view`, which answers from
`bento-view` itself, built to WebAssembly: a second reader in
TypeScript would drift from the one that draws. So after changing
`docs/views.md` or `crates/bento-view`, run
`apps/desktop/scripts/views-for-server.sh` and commit what it writes;
the reference lists only tags the app draws as parts of their own, and
tests on both sides hold it to the reader, and
`crates/bento-view/tests/reports.json` is read by both so a reader
changed without the script fails the server's tests. The paragraph
rides on the prompt that opens a session, so a session opened before
it never learns views, and `BENTO_VIEWS=false` (`viewsEnabled`) stops
new sessions being taught, not ones already taught. The app
counts how each finished view turned out (`view_shown`), and
`docs/views-eval.md` is how to measure an agent against the 90% bar.
