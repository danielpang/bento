<h1 align="center">How Bento works</h1>

A project is one or more git repositories. Work in it happens in sessions: a conversation with one agent, on its own branch, in its own git worktrees of the project's repositories. A workstream is a coordinator agent that starts sessions, called threads, and follows them for you. A [swarm](./swarms.md) is a planner and workers on one goal.

## Sessions, sandboxes and worktrees

One session, one branch, one sandbox. The sandbox is created on the first agent run and reused for later runs in that session. Setup dependencies and caches from earlier runs remain available.

A Docker sandbox outlives the server process. If the server restarts during a run, the sandbox continues and the server reattaches. What the agent said while no server was attached is read back from the CLI's own session record and appended to the transcript before live output resumes, and anything the sandbox replays of a transcript Bento already has is dropped by message id. A restart neither loses nor repeats the conversation.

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

A sandbox is a process on your machine with no isolation (the desktop app's default) or a Docker container (the default for `bento serve`). Choose in the app's settings.

## Spend

Spend is the model cost the tool reports, recorded per card and per project. The app's Analytics page shows it with agent runs over the last month by default or any window up to three years. Only Claude Code and pi report cost. Totals include a count of unmeasured runs; unmeasured runs are not treated as zero cost.

## Security

A Docker sandbox contains a proxy token instead of your model keys for supported providers, and never stores an MCP credential. See [security.md](./security.md).
