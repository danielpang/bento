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

## What is there, and what is not yet

The Mac app lists each machine's sessions after this Mac's, grouped by machine and project, with a mark on every row saying where it runs. Opening one reads the conversation, sends messages, stops the agent, answers its questions and opens pull requests on that machine. A machine that cannot be reached keeps its last list, dimmed, with the reason.

Not in this version:

- The board, Projects, Swarms and Artifacts show this Mac only. A new session is always started on this Mac.
- No TLS. Use SSH anywhere that is not a private network.
- The Mac app does not install or update Bento on the machine. When the versions differ, Settings, Machines says so.
