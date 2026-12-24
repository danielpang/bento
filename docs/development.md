<h1 align="center">Developing Bento from source</h1>

The Bento app is a Rust desktop app (`apps/desktop`) that starts a local server (`apps/server`) through a small Node sidecar. The `bento` command (`apps/cli`) runs the same server on a machine you own. For the command itself, see the [Bento CLI guide](./cli.md).

## Run the server

```bash
docker compose up -d postgres
docker compose build sandbox-image
cp .env.example .env
pnpm install
pnpm db:migrate
pnpm dev
```

The API listens on port 4400 and Postgres on 5439. Re-run `pnpm install` when dependencies change, and `pnpm db:migrate` after new migrations.

`pnpm dev:cli serve` builds the packages and runs the CLI from the checkout. `pnpm watch` rebuilds packages as they change.

## Run the desktop app

See [apps/desktop/scripts/README.md](../apps/desktop/scripts/README.md) for building and packaging the app, and [apps/desktop/sidecar/README.md](../apps/desktop/sidecar/README.md) for what the sidecar starts and the variables it reads.

## Tests and checks

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5439/app pnpm test
pnpm typecheck
cd apps/desktop && cargo test
```

Turbo passes only `DATABASE_URL` through to the test task. `pnpm lint` does nothing: no package defines a lint script.

## Sandboxes

`BENTO_SANDBOX_DRIVER=docker` (the default) runs each agent in a container built from `infra/sandbox-image`. `local-process` runs agents as processes on your machine with no isolation. `sandbox-runtime` runs them on the host too, inside the operating system's sandbox (Seatbelt on macOS, bubblewrap on Linux, where it needs the `bubblewrap` and `socat` packages): the agent can write only its worktree and cannot read your SSH keys or cloud credentials.

A Docker sandbox reaches its model through the server's model proxy, so the container holds a run token instead of your provider key. Each run first checks, from inside its sandbox, that it can reach the proxy, and keeps the raw keys with a note in its transcript when it cannot. With Docker Desktop or OrbStack a sandbox reaches a server on `localhost` through `host.docker.internal`. On Linux, set `BENTO_MCP_GATEWAY_URL` to an address both the server listens on and the container can reach. See [security.md](./security.md#model-keys-stay-encrypted-in-bento).

## Log export

The server logs through `console`, and every line can also be shipped as an OpenTelemetry log record over OTLP/HTTP. Local output never depends on the export.

Set `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (used as written) or `OTEL_EXPORTER_OTLP_ENDPOINT` (with `/v1/logs` appended). Credentials go in `OTEL_EXPORTER_OTLP_HEADERS` (or the `_LOGS_HEADERS` variant) as comma separated `key=value` pairs:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_EXPORTER_OTLP_HEADERS=x-api-key=abc123
```

`OTEL_SERVICE_NAME` sets the `service.name` resource attribute (default `bento-server`). The boot summary prints the destination as `log export: ...`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `EADDRINUSE` on 4400 | A stale process holds the port: `lsof -ti:4400 \| xargs kill` |
| Postgres connection refused | Start it: `docker compose up -d postgres` (port 5439) |
| Relation does not exist | Run `pnpm db:migrate` |
| A run fails on a missing image | Run `docker compose build sandbox-image` |
