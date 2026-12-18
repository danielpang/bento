# Remote machines

A second computer, such as a desktop at home or a cloud VM, can run Bento for you. It keeps its own database, sandboxes, checkouts and agent sign ins, and agents keep working there while your laptop sleeps. Your Mac app or terminal reaches it and shows its sessions beside your own.

There is no separate daemon: the remote is `bento serve` in local mode with remote access turned on, which puts an access token in front of every request.

## Set up the machine

Install Bento on the machine, sign in to the agent CLIs you want there (`claude`, `codex`, and so on), then run:

```bash
bento remote setup
```

This creates an access token, installs `bento serve --remote` as a systemd user service on `127.0.0.1:4400`, starts it, and prints the token once. Keep the token: only its sha256 hash is stored, in `remote-access.json` in the data directory, readable by you alone. Without systemd, `setup` prints the command to keep running yourself (under tmux, launchd, or your own service manager). To keep the service running after you log out, run `loginctl enable-linger $USER` once.

`bento serve --remote` does the same thing in the foreground, and `--port` changes the port.

The machine does not need Docker. When Docker is not running, `bento serve` keeps its data in a Postgres it runs itself from the data directory (nothing to install), and agents run as ordinary processes under your account, in a git worktree each, with no sandbox around them. It says so when it starts. That suits a machine that is yours alone. With Docker running, agents get a container each, and `--sandbox docker` refuses to start without it. A database the server once made in the data directory stays its database if you install Docker later.

| Command | What it does |
|---|---|
| `bento remote setup` | Creates a token if there is none, installs and starts the service. |
| `bento remote token` | Creates a token if there is none. It never prints an existing one. |
| `bento remote token --rotate` | Replaces the token. The running server takes the new one at once and refuses the old one. |
| `bento remote status` | Asks the running server what it is: version, migrations, sandbox, free disk, and which agents are installed and signed in. |

## Connect over SSH (the default)

The server listens on loopback only, so nothing on the network can reach it, and SSH carries every request. Your SSH keys and config are used as they are: if `ssh you@devbox` works in Terminal without a password, the app can connect.

**Mac app.** Turn on beta features, then open Settings, Machines, Add a machine. Type the SSH address (`you@devbox`, or `you@devbox:2222` for another SSH port), the Bento port if it is not 4400, and the token. The app opens `ssh -N -L` to the machine on a free local port, reconnects with backoff when the connection drops, and stops trying when the host key changed or the machine refused your keys, because only you can fix those. A first connection to a host trusts its key the way answering "yes" in Terminal would.

**Terminal.**

```bash
ssh -N -L 4400:127.0.0.1:4400 you@devbox &
bento login --server http://127.0.0.1:4400 --token bnt_...
bento --server http://127.0.0.1:4400
```

## Connect directly on a private network

On a home network or a private VPN such as Tailscale, the server can listen on the network itself:

```bash
bento serve --remote --host 0.0.0.0
```

It prints a connection string such as `bento://devbox:4400#bnt_...`; put the machine's private address in place of its name when your Mac cannot resolve it. Paste it into the Mac app (Add a machine, Connection string) or `bento login --server 'bento://10.0.0.5:4400#bnt_...'`.

This connection is plain HTTP, so the token and everything else travel unencrypted. Both the app and the CLI refuse a connection string with a public address and say to use SSH instead. Loopback, the private ranges (10/8, 172.16/12, 192.168/16), link local, 100.64/10 (Tailscale), private IPv6 and `.local` names are accepted.

## What the token protects

With remote access on, every route under `/api`, the event streams included, answers 401 without the token. These keep their own authentication: `/api/health` (no data), webhooks (signed by their sender), the routes agents call with their run's grant (the model proxy, the MCP gateway, the project tools) and the MCP endpoint, which has its own OAuth. The folder picker is closed, because through a tunnel every request looks like it comes from the machine itself.

A local server that listens off loopback without remote access refuses to start, because local mode has no sign in. The Docker Compose setup publishes the container's port to the host's loopback only and says so with `BENTO_PUBLISHED_TO_LOOPBACK=true`, which is the only reason to set it.

## Start work on a machine

Once a machine is added, the new session composer, the board's New card and a new workstream each have a Machine picker beside the agent and model. It starts on This Mac and remembers your choice per project. A machine that cannot take the work stays in the list, disabled, with the reason under its name: unreachable, the agent not installed there, or the agent not signed in there (sign in on the machine, then try again).

The first time you pick a machine for a project it does not have yet, the app puts the project there before it starts the work, and the composer says what it is doing ("Cloning app on devbox: receiving objects 45%"):

1. The machine clones each of the project's repositories into `repos/<name>` in its data directory, from the same remote this Mac's checkout uses, with the machine's own git credentials (its SSH keys, its credential helper). Nothing from this Mac is sent: no keys, no tokens, no sign ins. Git never prompts: a clone that needs a password fails and says why.
2. It creates the project there with the same repository names and default branches.
3. It copies the pipeline: the stages, the agents (harness, model, skill) and each repository's setup and test commands, through the same file as Settings, Pipeline, Export.

If a step fails, the composer keeps your message and shows the failure in git's words. A failed clone leaves no folder behind, and the next try finds a clone or a project that was already made rather than making it twice. A repository with no git remote cannot go to another machine, and the picker says so.

Only `https://` and SSH (`git@host:owner/repo.git`, `ssh://`) addresses are cloned. An address with a user name and token in it is refused, and so is anything git would read as an option, a local path, `file://`, or a transport helper.

## One project on every machine

A project on this Mac and a project on a machine are the same project when they have the same repositories, named by their remote (`github.com/acme/app`, whatever the scheme, user, port or `.git`). Names and ids are not compared: each server makes its own ids, and every id goes to the server it came from. The server works the keys out (`GET /api/projects/identities`), so the app never parses a remote itself.

For a project that is on both, the app shows one project:

- **Sessions** lists the machine's conversations among this Mac's, newest first, each marked with where it runs. A machine's project that this Mac does not have keeps a group of its own, labelled with the machine.
- **Board** puts the machine's cards in this Mac's lanes, matched by stage name, each marked with its machine. A stage only the machine has gets a lane of its own, labelled "Only on devbox". Opening a card, moving it, messaging, stopping, answering its questions, its artifacts and its pull requests all go to the card's own machine, and Move offers that machine's stages.
- **Workstreams** lists every machine's workstreams with a mark. Opening one routes its chat, threads, settings and pull requests to that machine.

## Move a session or card to another machine

A session or a card can move to another machine and come back: the button with an arrow out of a box in the session's header or the card's drawer ("Move to machine", or "Move to this Mac" for one that is on a machine). It is a move, not a copy. Afterwards the card lives on the other machine, and the machine it left keeps a pointer that refuses new work and says where the card went.

The sheet names what moves, says what the move carries, and lists where it can go, each place that cannot take it with the reason. Before anything moves the chosen machine is asked whether it can take it, and the sheet shows only what stops the move: another branch of the same name with other commits, an agent that is not installed or signed in there, Bento versions or databases that do not match, or no room.

A machine that does not have the project yet says "Clones the project there first". The move then starts by cloning each repository there with the machine's own git credentials and creating the project, the same way starting a session on that machine does. If the clone fails, nothing is moved: the session stays where it was, and the sheet gives git's reason and says to give the machine access to the repository or clone it there yourself, then move again.

Where the machine lacks the commit the branch starts from, even after a fetch, the whole history travels. The agent's own session travels too where it can (Claude Code on the local process driver, on both sides); otherwise the agent starts a new session there, given the conversation so far.

One click moves it. The steps are Cloning (when the project is not there), Saving work, Sending, and Setting up on the machine, and Cancel works until the machine has everything. While the agent is in the middle of a turn the sheet says "Moves when this turn ends" and waits, or "Stop and move now" stops the turn first. An agent held open between turns is let go, and keeps its session. A failure leaves the card where it was, working as before, and offers Retry.

What travels: the card, its conversation (every run, event, message, question and artifact, with the same ids), its pull request records, and its repositories. The branch goes as a git bundle; work the agent did not commit is carried in a temporary commit that never touches the branch, and arrives as it was: changed files still changed, new files still untracked. What never travels: keys of any kind, sign ins, MCP credentials, run tokens, and the sandbox. The archive goes from one machine to the other through the app, which never holds it in memory.

Files git ignores (a `.env`, `node_modules`, build output) stay where they were, and the sheet names a few of them so you know what to set up again on the other machine. They are still in place when the card comes back within the five days the old checkout is kept. Keys belong in Settings on each machine, not in the checkout.

If Bento Native quits or loses a machine in the last moment of a move, after the other machine has the card and before the first one was told, nothing is lost: the next time both machines are connected the app finishes the move by itself and says so. A move that had not arrived yet is undone the same way, and the card stays where it was.

Once moved, the row in Sessions or on the board stays where it was with the other machine's mark, and an open conversation follows it. The machine it left keeps the old checkout for five days, then removes it.

Swarms do not move yet, and neither does a card on a runner or a hosted sandbox. A thread moves only with its workstream, and a workstream's chat card only as part of it.

## Move a workstream to another machine

A workstream (a chat, its coordinator, and every thread it started) moves as one: the Move button at the end of its row on Workstreams, or in the open workstream's header. The sheet is the same one a card uses. It lists the threads that go with the chat and which of them are working. The chosen machine also checks:

- How many threads move, and how many of them are finished.
- The coordinator's agent and the agent of every thread still open, installed and signed in there.
- The project's goal, instructions, memory and files. A machine whose project has none yet takes them; one that has its own keeps them, and the sheet says the workstream will use those there. Files go by name, and a file of the same name already there is kept.

While the coordinator or any thread is in the middle of a turn the sheet waits, naming which agent is working, and "Stop and move now" stops that agent. Every branch goes in one bundle per repository, each thread's uncommitted work with it, and the transcripts keep their ids, so the coordinator is not told again about threads it already heard from. The chat's agent session travels as a card's does; where it cannot, the next message starts a new session given the conversation so far.

The machine it left keeps a pointer row ("Moved to devbox. It continues there.") that opens the workstream where it went; its chat, threads and the coordinator's commands all refuse new work. If the workstream was used where it was before the move finished, the move stops there: the copy just made on the other machine is turned into a pointer back, and the sheet says so. Moving it back replaces the pointer.

## What is not there yet

- Swarms, Artifacts and Analytics show this Mac only.
- No TLS. Use SSH anywhere that is not a private network.
- The Mac app does not install or update Bento on the machine. When the versions differ, Settings, Machines says so.
