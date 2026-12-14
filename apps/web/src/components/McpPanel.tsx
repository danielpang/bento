import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { BentoClient, McpCatalogEntry, McpServerStatus, McpStatus } from "@bento/api-client";
import { BetaOnly } from "../beta.js";
import { ConfirmDialog } from "./PromptDialog.js";
import { McpConnectionsSection } from "./McpConnections.js";
import { SecretField } from "./SecretField.js";
import { SettingsCardSkeleton } from "./Skeleton.js";
import { useToast } from "./Toasts.js";
import { startIntegration, useDesktopIntegrationRevision } from "../desktop.js";
import { DesktopIntegrationNote } from "./DesktopIntegrationNote.js";

/**
 * The MCP tab: the organization defines its MCP servers once and every agent
 * run gets them. Keys are stored encrypted and never shown again; agents see
 * only a run-scoped gateway token. "Your connections" is the member's own
 * servers; "Team servers" is the registry. Local mode shows only the first.
 */
export function McpPanel({ client, mode }: { client: BentoClient; mode: "local" | "multi" }) {
  const revision = useDesktopIntegrationRevision();
  const toast = useToast();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [teamCustomOpen, setTeamCustomOpen] = useState(false);

  useMcpOutcome();

  const reload = useCallback(async () => {
    try {
      setStatus(await client.mcpStatus());
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await reload();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  if (loadFailed) {
    return (
      <section className="section settings-card">
        <h3 className="settings-title">MCP servers</h3>
        <p className="error">Could not reach the server, so this cannot list MCP servers.</p>
        <button className="btn" disabled={busy} onClick={() => void act(async () => {})}>
          Retry
        </button>
      </section>
    );
  }
  if (!status) return <SettingsCardSkeleton rows={2} />;

  // The servers whose credential is the viewer's to manage: personal servers,
  // plus per-member team servers.
  const yours = status.servers.filter(
    (s) => (s.personal && s.mine) || (!s.personal && s.userCredential !== null),
  );
  // The team registry and, for admins, teammates' personal servers.
  const teamServers = status.servers.filter((s) => !s.personal);
  const othersPersonal = status.servers.filter((s) => s.personal && !s.mine);

  return (
    <>
      <section className="section settings-card">
        <h3 className="settings-title">Existing connections</h3>
        <DesktopIntegrationNote />
        <p className="muted">
          {mode === "local"
            ? "Servers your runs get, with the credentials you connect here."
            : "Servers only your runs get, and the team servers that ask you to sign in with your own account. A run you start uses your connections; nothing here is shared with the team."}
        </p>
        {yours.length === 0 && <p className="muted">Nothing to connect yet.</p>}
        {yours.map((server) => (
          <McpServerCard
            key={server.id}
            server={server}
            mode="mine"
            canManage={status.canManage}
            busy={busy}
            act={act}
            client={client}
          />
        ))}
      </section>
      <ConnectionCatalog
        client={client}
        busy={busy}
        act={act}
        onAddCustom={() => setCustomOpen((was) => !was)}
        customOpen={customOpen}
        customForm={
          <AddServerCard
            client={client}
            busy={busy}
            act={act}
            personal
            bare
            open={customOpen}
            onOpenChange={setCustomOpen}
          />
        }
      />

      {mode === "multi" && (
      <section className="section settings-card">
        <h3 className="settings-title">Team servers</h3>
        <p className="muted">
          Servers defined here are available to every agent this team runs, on every harness.
          Agents connect through Bento with a token that lives only as long as the run: stored
          keys and sign-ins stay on the server, encrypted.
        </p>
        {teamServers.length === 0 && <p className="muted">No team servers yet.</p>}
        {teamServers.map((server) => (
          <McpServerCard
            key={server.id}
            server={server}
            mode="team"
            canManage={status.canManage}
            busy={busy}
            act={act}
            client={client}
          />
        ))}
        {status.canManage && othersPersonal.length > 0 && (
          <>
            <p className="muted" style={{ marginTop: 16 }}>
              Personal servers your teammates added. You can turn one off or remove it, but only
              its owner sees its credentials.
            </p>
            {othersPersonal.map((server) => (
              <McpServerCard
                key={server.id}
                server={server}
                mode="governance"
                canManage={status.canManage}
                busy={busy}
                act={act}
                client={client}
              />
            ))}
          </>
        )}
        {status.canManage && (
          <div className="actions">
            <button className="btn btn-ghost" onClick={() => setTeamCustomOpen(true)}>
              Custom MCP
            </button>
          </div>
        )}
      </section>
      )}
      {mode === "multi" && status.canManage && (
        <AddServerCard
          client={client}
          busy={busy}
          act={act}
          open={teamCustomOpen}
          onOpenChange={setTeamCustomOpen}
        />
      )}
      {/* Bento as the MCP server outside agents connect to. Beta. */}
      <BetaOnly>
        <McpConnectionsSection client={client} />
      </BetaOnly>
    </>
  );
}

async function connectTo(
  client: BentoClient,
  act: (fn: () => Promise<unknown>) => Promise<void>,
  serverId: string,
) {
  await act(async () => {
    await startIntegration("mcp", () => client.startMcpConnect(serverId));
  });
}

/** A server added by URL 404s on the icon route and gets the monogram. */
function iconUrlFor(url: string): string | null {
  try {
    return `/api/mcp/catalog/icon/${encodeURIComponent(new URL(url).hostname.toLowerCase())}`;
  } catch {
    return null;
  }
}

/** Green: a run would get it. Red: on but unconnected. Grey: switched off. */
function connectionDot(args: {
  enabled: boolean;
  authType: "none" | "api_key" | "oauth";
  connected: boolean;
  needsMe: boolean;
}): "succeeded" | "failed" | "cancelled" | undefined {
  if (!args.enabled) return "cancelled";
  if (args.authType === "none" || args.connected) return "succeeded";
  if (args.needsMe) return "failed";
  return undefined;
}

function ScopeChip({ server }: { server: McpServerStatus }) {
  const label = server.personal ? "personal" : server.credentialScope === "user" ? "each member" : "team";
  return <span className="chip chip-soft">{label}</span>;
}

/**
 * One server row. "mine" is the caller's to connect and manage, "team" is a
 * shared server admins manage, "governance" is a teammate's personal server
 * an admin can only turn off or remove.
 */
function McpServerCard({
  server,
  mode,
  canManage,
  busy,
  act,
  client,
}: {
  server: McpServerStatus;
  mode: "mine" | "team" | "governance";
  canManage: boolean;
  busy: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  client: BentoClient;
}) {
  const toast = useToast();
  const [removing, setRemoving] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");

  const perMember = server.authType === "oauth" && server.credentialScope === "user";
  const iConnect = mode === "mine";
  const cred = server.personal ? server.userCredential : perMember ? server.userCredential : server.orgCredential;
  const connected = Boolean(cred?.connected);
  /** Red only where this viewer has something to do on this row. */
  const needsMe =
    !connected &&
    server.authType !== "none" &&
    (iConnect || (mode === "team" && !perMember));
  const hint = server.personal ? server.userCredential?.hint ?? null : server.orgCredential?.hint ?? null;
  const dot = connectionDot({ enabled: server.enabled, authType: server.authType, connected, needsMe });

  const statusLine: string | null = (() => {
    if (mode === "governance") return `Personal server${server.ownerName ? ` from ${server.ownerName}` : ""}.`;
    if (server.authType === "none") return "No sign in needed.";
    if (mode === "team" && !iConnect) {
      if (perMember) return "Each member signs in, under Existing connections above.";
      if (server.authType === "api_key")
        return server.orgCredential ? `Key stored for the team: ${server.orgCredential.hint}` : "No key stored yet.";
      return server.orgCredential?.connected
        ? "Connected once for the whole team."
        : "Not connected yet. An owner or admin signs in for the team.";
    }
    if (server.authType === "api_key")
      return connected ? `Your key is stored: ${hint}` : "No key stored, so your runs do not get this server.";
    return connected ? null : "Not connected";
  })();

  return (
    <div className="criterion">
      <div className="criterion-cmd">
        <span className="mcp-entry-head">
          {statusLine === null ? (
            <span className="dot" data-state={dot} role="img" aria-label="Connected" />
          ) : (
            <span className="dot" data-state={dot} aria-hidden="true" />
          )}
          <ServiceMark iconUrl={iconUrlFor(server.url)} title={server.name} />
          <strong>{server.name}</strong>
          <ScopeChip server={server} />
          {!server.enabled && <span className="chip chip-empty">off</span>}
        </span>
        <p className="muted">{server.url}</p>
        {statusLine !== null && <p className={needsMe ? "error" : "muted"}>{statusLine}</p>}
        {iConnect && server.authType === "api_key" && (
          <SecretField
            value={keyDraft}
            onChange={setKeyDraft}
            label={`API key for ${server.name}`}
            placeholder={connected ? "Replace your stored key" : "Paste the API key"}
            submitLabel={connected ? "Replace" : "Save"}
            busy={busy}
            onSubmit={() =>
              void act(async () => {
                await client.setMcpApiKey(server.id, keyDraft);
                setKeyDraft("");
                toast.note("The key checked out against the server and is stored encrypted.");
              })
            }
          />
        )}
      </div>
      {/* Connecting is the viewer's own action. Enable, disable and remove
          belong to a personal server's owner or an admin. */}
      {(iConnect || canManage) && (
        <div className="actions">
          {iConnect && server.authType === "oauth" && !connected && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void connectTo(client, act, server.id)}
            >
              Connect
            </button>
          )}
          {iConnect && server.authType === "oauth" && connected && (
            <button className="btn btn-ghost" disabled={busy} onClick={() => setDisconnecting(true)}>
              Disconnect
            </button>
          )}
          <button
            className="btn"
            disabled={busy}
            onClick={() => void act(() => client.updateMcpServer(server.id, { enabled: !server.enabled }))}
          >
            {server.enabled ? "Disable" : "Enable"}
          </button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => setRemoving(true)}>
            Remove
          </button>
        </div>
      )}
      {disconnecting && (
        <ConfirmDialog
          title={`Disconnect ${server.name}?`}
          description="This drops the stored sign in. Agents lose this server on their next run until you connect it again. The server itself stays in the list."
          confirmLabel="Disconnect"
          destructive
          onClose={() => setDisconnecting(false)}
          onConfirm={() =>
            act(() =>
              perMember || server.personal
                ? client.disconnectMcpUserCredential(server.id)
                : client.disconnectMcpCredential(server.id),
            )
          }
        />
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove ${server.name}?`}
          description="This disconnects it and deletes its stored credentials. Agents lose the server on their next run."
          confirmLabel="Remove"
          destructive
          onClose={() => setRemoving(false)}
          onConfirm={() => act(() => client.deleteMcpServer(server.id))}
        />
      )}
    </div>
  );
}

interface ConnectChoice {
  id: string;
  label: string;
  help: string;
  authType: "none" | "api_key" | "oauth";
  credentialScope: "org" | "user";
}

const CONNECT_CHOICES: ConnectChoice[] = [
  // Each member first: it is the default.
  {
    id: "oauth_user",
    label: "Each member signs in",
    help: "Everyone connects their own account, and a run uses whoever started it.",
    authType: "oauth" as const,
    credentialScope: "user" as const,
  },
  {
    id: "oauth_org",
    label: "Sign in once for the whole team",
    help: "An owner or admin connects an account and every agent on the team uses it.",
    authType: "oauth" as const,
    credentialScope: "org" as const,
  },
  {
    id: "api_key",
    label: "The team shares an API key",
    help: "You paste it once, it is stored encrypted, and every agent on the team uses it.",
    authType: "api_key" as const,
    credentialScope: "org" as const,
  },
  {
    id: "none",
    label: "No sign in",
    help: "The server is open and needs no credential.",
    authType: "none" as const,
    credentialScope: "org" as const,
  },
];

/** Mirrors the server's CATALOG_CATEGORIES, as display order only. */
const CATEGORIES = ["Analytics", "Dev tools", "Data", "Design", "Docs", "Project", "Payments"];

const PERSONAL_CHOICES: ConnectChoice[] = [
  {
    id: "oauth_user",
    label: "Sign in",
    help: "Connect your own account; only your runs get this server.",
    authType: "oauth" as const,
    credentialScope: "user" as const,
  },
  {
    id: "api_key",
    label: "API key",
    help: "Stored encrypted for you, used only on your runs.",
    authType: "api_key" as const,
    credentialScope: "user" as const,
  },
  {
    id: "none",
    label: "No auth",
    help: "The server is open and needs no credential.",
    authType: "none" as const,
    credentialScope: "user" as const,
  },
];

/**
 * The browsable list of connections, from the public MCP registry. An entry
 * fills in name, URL, transport and tool name, so the only decision left is
 * who connects.
 */
function ConnectionCatalog({
  client,
  busy,
  act,
  onAddCustom,
  customOpen,
  customForm,
}: {
  client: BentoClient;
  busy: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  onAddCustom: () => void;
  customOpen: boolean;
  customForm: ReactNode;
}) {
  const [entries, setEntries] = useState<McpCatalogEntry[] | null>(null);
  const [reachable, setReachable] = useState(true);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  /** Null is "All": every entry, mapped or not. */
  const [category, setCategory] = useState<string | null>(null);

  const shown = (entries ?? []).filter((entry) => category === null || entry.category === category);

  const load = useCallback(async () => {
    try {
      const res = await client.mcpCatalog(search);
      setEntries(res.entries);
      setReachable(res.reachable);
    } catch {
      setEntries([]);
      setReachable(false);
    }
  }, [client, search]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="section settings-card">
      <h3 className="settings-title">Add a connection</h3>
      {!customOpen && (
        <p className="muted">
          Servers published to the{" "}
          <a href="https://registry.modelcontextprotocol.io/" target="_blank" rel="noreferrer">
            public MCP registry
          </a>
          .
        </p>
      )}
      <form
        className="actions"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(query.trim());
        }}
      >
        {!customOpen && (
          <>
            <input
              className="input"
              placeholder="Search connections, like Notion or Sentry"
              aria-label="Search connections"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="btn" type="submit" disabled={busy}>
              Search
            </button>
          </>
        )}
        {/* Offered when a search finds nothing: the by-URL form takes the card over. */}
        <button
          className="btn btn-ghost"
          type="button"
          onClick={onAddCustom}
          aria-expanded={customOpen}
        >
          {customOpen ? (
            <>
              <span aria-hidden="true">←</span> Browse the registry
            </>
          ) : (
            "Custom MCP"
          )}
        </button>
      </form>

      {!customOpen && (
        <div className="pill-row" role="group" aria-label="Filter by category">
          <button
            type="button"
            className="pill"
            data-on={category === null || undefined}
            aria-pressed={category === null}
            onClick={() => setCategory(null)}
          >
            All
          </button>
          {/* Only categories something in this list has. */}
          {CATEGORIES.filter((name) => (entries ?? []).some((entry) => entry.category === name)).map(
            (name) => (
              <button
                key={name}
                type="button"
                className="pill"
                data-on={category === name || undefined}
                aria-pressed={category === name}
                onClick={() => setCategory(category === name ? null : name)}
              >
                {name}
              </button>
            ),
          )}
        </div>
      )}

      {customOpen && customForm}

      {!customOpen && entries === null && <p className="muted">Loading connections.</p>}
      {!customOpen && entries !== null && !reachable && (
        <p className="muted">
          The connection registry could not be reached, so there is nothing to browse right now.
          You can still add a server by URL with Custom MCP.
        </p>
      )}
      {!customOpen && entries !== null && reachable && entries.length === 0 && (
        <p className="muted">No connections match that search.</p>
      )}

      {(customOpen ? [] : shown).map((entry) => (
        <div className="criterion" key={entry.name}>
          <div className="criterion-cmd">
            <span className="mcp-entry-head">
              <ServiceMark iconUrl={entry.iconUrl} title={entry.title} />
              <strong>{entry.title}</strong>
              {entry.featured && <span className="chip">featured</span>}
              <span className="chip chip-soft">{entry.publisher}</span>
              {entry.added && <span className="chip">added</span>}
            </span>
            {entry.description && <p className="muted">{entry.description}</p>}
          </div>
          <div className="actions">
            <button
              className={entry.added ? "btn btn-primary icon-button" : "btn btn-primary"}
              disabled={busy || entry.added}
              // The icon replaces the button's only label, so it gets a
              // title.
              {...(entry.added ? { title: `${entry.title} added`, "aria-label": `${entry.title} added` } : {})}
              onClick={() =>
                void act(async () => {
                  // A catalog server is the member's own, and Bento asks the
                  // server how it authenticates.
                  await client.createMcpServer({
                    name: entry.title.slice(0, 120),
                    slug: entry.slug,
                    url: entry.url,
                    transport: entry.transport,
                    personal: true,
                  });
                  await load();
                })
              }
            >
              {entry.added ? (
                <svg
                  className="check-mark"
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M3.5 8.5l3 3 6-7.5" />
                </svg>
              ) : (
                "Add"
              )}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

function ServiceMark({ iconUrl, title }: { iconUrl: string | null; title: string }) {
  const [failed, setFailed] = useState(false);
  const letter = (title.trim()[0] ?? "?").toUpperCase();
  if (!iconUrl || failed) {
    return (
      <span className="mcp-mark mcp-mark-letter" aria-hidden="true">
        {letter}
      </span>
    );
  }
  return (
    <img
      className="mcp-mark"
      src={iconUrl}
      alt=""
      aria-hidden="true"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

function AddServerCard({
  client,
  busy,
  act,
  personal = false,
  open,
  onOpenChange,
  bare = false,
}: {
  client: BentoClient;
  busy: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  personal?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bare?: boolean;
}) {
  const choices = personal ? PERSONAL_CHOICES : CONNECT_CHOICES;
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [choice, setChoice] = useState(choices[0]!.id);
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [transport, setTransport] = useState<"http" | "sse">("http");
  const [apiKeyHeader, setApiKeyHeader] = useState("Authorization");

  function deriveSlug(from: string): string {
    return from
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
  }

  const picked = choices.find((c) => c.id === choice) ?? choices[0]!;
  const ready = name.trim() && slug.trim() && url.trim();

  // The parent owns the trigger, so this is only the form.
  if (!open) return null;

  const Wrapper = bare ? "div" : "section";
  return (
    <Wrapper className={bare ? undefined : "section settings-card"}>
      {!bare && (
        <h3 className="settings-title">{personal ? "Add your own server" : "Add a team server"}</h3>
      )}
      {!personal && (
        <p className="muted">
          Agents pick the server up on their next run.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          void act(async () => {
            await client.createMcpServer({
              name: name.trim(),
              slug,
              url: url.trim(),
              transport,
              authType: picked.authType,
              credentialScope: picked.credentialScope,
              personal,
              ...(apiKeyHeader.trim() && apiKeyHeader !== "Authorization"
                ? { apiKeyHeader: apiKeyHeader.trim() }
                : {}),
            });
            setName("");
            setSlug("");
            setSlugTouched(false);
            setUrl("");
            setChoice(choices[0]!.id);
            setTransport("http");
            setApiKeyHeader("Authorization");
            if (personal) onOpenChange(false);
          });
        }}
      >
        <div className="field-row">
          <label className="field">
            <span className="label">Name</span>
            <input
              className="input"
              placeholder="Notion, Sentry"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!slugTouched) setSlug(deriveSlug(e.target.value));
              }}
            />
          </label>
          <label className="field">
            <span className="label">URL</span>
            <input
              className="input"
              placeholder="https://example.com/mcp"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </label>
        </div>
        <fieldset className="mcp-choices">
          <legend className="label">{personal ? "Auth" : "Who connects"}</legend>
          {choices.map((c) => (
            <label key={c.id} className="mcp-choice">
              <input
                type="radio"
                name={personal ? "mcp-personal-connect" : "mcp-connect"}
                checked={choice === c.id}
                disabled={busy}
                onChange={() => setChoice(c.id)}
              />
              <span>
                <strong>{c.label}</strong>
                {!personal && <span className="muted"> {c.help}</span>}
              </span>
            </label>
          ))}
        </fieldset>
        <details className="mcp-advanced">
          <summary>Advanced</summary>
          <div className="field-row">
            <label className="field">
              <span className="label">Tool name</span>
              <input
                className="input"
                placeholder="the name agents see"
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(deriveSlug(e.target.value));
                }}
              />
            </label>
            <label className="field">
              <span className="label">Transport</span>
              <select
                className="input"
                value={transport}
                onChange={(e) => setTransport(e.target.value as "http" | "sse")}
              >
                <option value="http">Streamable HTTP</option>
                <option value="sse">SSE (older servers)</option>
              </select>
            </label>
            {picked.authType === "api_key" && (
              <label className="field">
                <span className="label">Header</span>
                <input
                  className="input"
                  placeholder="normally Authorization"
                  value={apiKeyHeader}
                  onChange={(e) => setApiKeyHeader(e.target.value)}
                />
              </label>
            )}
          </div>
        </details>
        <div className="actions">
          <button className="btn btn-primary" type="submit" disabled={busy || !ready}>
            Add server
          </button>
          <button className="btn btn-ghost" type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </button>
        </div>
      </form>
    </Wrapper>
  );
}

const OUTCOMES: Record<string, string> = {
  connected: "MCP server connected.",
  invalid: "That connection link had expired. Start it again.",
  organization: "You switched organizations part way through. Switch back and connect again.",
  denied: "You are not allowed to connect this server.",
  unconfigured: "This server has no signing key configured.",
  failed: "The sign in did not complete. Try again.",
};

function useMcpOutcome(): void {
  const toast = useToast();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("mcp");
    if (!result) return;
    const message = OUTCOMES[result];
    if (message) {
      if (result === "connected") toast.note(message);
      else toast.fail(message);
    }
    params.delete("mcp");
    const query = params.toString();
    history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  }, [toast]);
}
