<h1 align="center">How Bento works</h1>

A project is one or more git repositories. Work in it happens in sessions: a conversation with one agent, on its own branch, in its own git worktrees of the project's repositories. A workstream is a coordinator agent that starts sessions, called threads, and follows them for you. A [swarm](./swarms.md) is a planner and workers on one goal.

## Sessions, sandboxes and worktrees

One session, one branch, one sandbox. The sandbox is created on the first agent run and reused for later runs in that session. Setup dependencies and caches from earlier runs remain available.

Hosted sandboxes outlive the server process. If the server restarts during a run, the sandbox continues and the server reattaches. What the agent said while no server was attached is read back from the CLI's own session record and appended to the transcript before live output resumes, and anything the sandbox replays of a transcript Bento already has is dropped by message id. A deploy neither loses nor repeats the conversation.

Follow-up messages resume the CLI session when the tool exposes a session id (Claude Code, Codex, Cursor, opencode, pi, Antigravity, Muse Code, fx). If the session is unavailable, Bento starts a new run with a compacted transcript. See [agents.md](./agents.md#talking-to-a-working-agent) for per-tool behavior.

**Multi-repository projects.** Each repository gets a worktree under one feature workspace:

```
<data-dir>/worktrees/<featureId>/web
<data-dir>/worktrees/<featureId>/api
```

With one repository, the agent starts in that checkout. With several, it starts at the workspace root and the prompt lists each checkout. The first repository is primary: project repository fields follow it.

## What a sandbox contains

Git, the supported coding agent CLIs, and no language runtime. With the local process driver the agent uses whatever is installed on your machine.

A repository can carry two commands:

| Command | Timing | Purpose |
| --- | --- | --- |
| Setup | Once per sandbox, before the first agent run | Install a language, tools, dependencies |
| Test | Run by the agent | Check its own work |

A setup command that exits with an error fails the run before the agent starts, and its output appears in the transcript.

Local deployments use Docker containers (default) or an in-process driver with no isolation. Hosted deployments use a Fly Sprite, falling back to a Modal sandbox when a sprite cannot be made. Teams with the network lock on run on Modal. All drivers share one interface.

## Spend

Spend is the model cost the tool reports, recorded per card and per project. The console's Analytics page (the chip in the top bar) shows it with agent runs over the last month by default or any window up to three years. Only Claude Code and pi report cost. Separately, hosted Bento bills agent hours against the team's plan and pauses work at the plan's limit. A run that Bento or its sandbox failed is not billed. Totals include a count of unmeasured runs; unmeasured runs are not treated as zero cost.

## Tenancy

Local mode: one user, no organizations, `organization_id` is null everywhere.

Multi mode: projects belong to an organization. All members of that organization see all of its projects. There is no per-project sharing.

Three isolation layers:

- Route checks re-read membership on every request.
- Row-level security confines organization data to the caller's organization and personal API keys to the caller's user.
- Insert triggers derive `organization_id` from the parent row.

Table-level detail: [diagrams/database_schema.md](./diagrams/database_schema.md).

## Security

On hosted Bento, a sandbox contains a proxy token instead of personal or shared organization model keys for supported providers, never stores an MCP credential, and can be cut off from the internet by a team owner or admin. See [security.md](./security.md).
