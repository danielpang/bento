import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { AppContext } from "./context.js";
import { loadEnv } from "./env.js";
import {
  isLoopbackHostname,
  isLoopbackRequest,
  LOCAL_HOST_REFUSED,
  localRequestAllowed,
  parseLocalAllowedHosts,
  requestHostname,
} from "./local-host.js";
import { activeOrg, actor, actorMiddleware } from "./middleware/actor.js";

/**
 * Local mode has no sign in, so the Host a request was addressed to is
 * what tells the local user's browser apart from a web page that
 * pointed its own domain at 127.0.0.1 (DNS rebinding). These pin the
 * rule; local-host.e2e.test.ts drives it through a real server.
 */

const withHost = (host: string | null, url = "http://127.0.0.1:4400/api/projects") =>
  new Request(url, host === null ? {} : { headers: { host } });

test("loopback names are loopback, and nothing that merely contains one is", () => {
  for (const name of ["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) {
    assert.equal(isLoopbackHostname(name), true, name);
  }
  for (const name of [
    "rebind.example",
    "192.168.1.20",
    "10.0.0.1",
    "0.0.0.0",
    "host.docker.internal",
    "localhost.evil.example",
    "evil-localhost",
    "127.0.0.1.evil.example",
    "128.0.0.1",
    "::2",
    "",
  ]) {
    assert.equal(isLoopbackHostname(name), false, name);
  }
});

test("the Host header decides, not the URL, because an absolute request line can disagree with it", () => {
  assert.equal(requestHostname(withHost("localhost:4400")), "localhost");
  assert.equal(requestHostname(withHost("[::1]:4400")), "[::1]");
  assert.equal(requestHostname(withHost("Rebind.Example:4400")), "rebind.example");
  // The URL says loopback, the browser said otherwise: the browser wins.
  assert.equal(requestHostname(withHost("rebind.example:4400", "http://localhost:4400/api/projects")), "rebind.example");
  assert.equal(isLoopbackRequest(withHost("rebind.example:4400", "http://localhost:4400/x")), false);
  // An in-process request has no Host header; its URL stands in.
  assert.equal(requestHostname(withHost(null, "http://localhost/api/projects")), "localhost");
  assert.equal(isLoopbackRequest(withHost(null, "http://rebind.example/x")), false);
});

test("a Host header that tries to smuggle a loopback name past the parser is still the foreign name", () => {
  assert.equal(requestHostname(withHost("localhost@rebind.example")), "rebind.example");
  assert.equal(requestHostname(withHost("rebind.example#localhost")), "rebind.example");
  assert.equal(requestHostname(withHost("rebind.example/localhost")), "rebind.example");
  assert.equal(isLoopbackRequest(withHost("localhost:4400@rebind.example")), false);
  assert.equal(requestHostname(withHost("[not an address")), null);
  assert.equal(isLoopbackRequest(withHost("[not an address")), false, "unreadable is refused");
});

test("a listed name is allowed alongside loopback, and nothing else is", () => {
  const allowed = ["bento.lan"];
  assert.equal(localRequestAllowed(withHost("localhost:4400"), allowed), true);
  assert.equal(localRequestAllowed(withHost("BENTO.LAN:4400"), allowed), true, "case and port do not matter");
  assert.equal(localRequestAllowed(withHost("evil.lan:4400"), allowed), false);
  assert.equal(localRequestAllowed(withHost("bento.lan.evil.example"), allowed), false);
  assert.equal(localRequestAllowed(withHost("rebind.example"), []), false);
});

test("BENTO_LOCAL_ALLOWED_HOSTS takes bare host names and refuses anything wider", () => {
  assert.deepEqual(parseLocalAllowedHosts(undefined), []);
  assert.deepEqual(parseLocalAllowedHosts(""), []);
  assert.deepEqual(parseLocalAllowedHosts(" Bento.LAN , 192.168.1.20,bento.lan,, "), ["bento.lan", "192.168.1.20"]);
  for (const bad of ["http://bento.lan", "bento.lan:4400", "*.lan", "*", "bento.lan/x", "::1", "bad_name.lan", "-x.lan"]) {
    assert.throws(() => parseLocalAllowedHosts(bad), /BENTO_LOCAL_ALLOWED_HOSTS/, bad);
  }
});

test("loadEnv reads the list in local mode and refuses it in multi mode", () => {
  assert.deepEqual(loadEnv({}).BENTO_LOCAL_ALLOWED_HOSTS, []);
  assert.deepEqual(loadEnv({ BENTO_LOCAL_ALLOWED_HOSTS: "bento.lan" }).BENTO_LOCAL_ALLOWED_HOSTS, ["bento.lan"]);
  assert.throws(() => loadEnv({ BENTO_LOCAL_ALLOWED_HOSTS: "*.lan" }), /Not a host name: \*\.lan/);
  assert.throws(
    () =>
      loadEnv({
        BENTO_MODE: "multi",
        BENTO_SECRET_KEY: "a".repeat(64),
        BETTER_AUTH_SECRET: "b".repeat(64),
        BENTO_LOCAL_ALLOWED_HOSTS: "bento.lan",
      }),
    /applies to local mode only/,
  );
});

function guarded(ctx: AppContext) {
  let reached = 0;
  const app = new Hono()
    .use("*", actorMiddleware(ctx))
    .get("/whoami", (c) => {
      reached++;
      return c.json({ user: actor(c), org: activeOrg(c) });
    })
    .patch("/write", (c) => {
      reached++;
      return c.json({ ok: true });
    });
  return { app, reached: () => reached };
}

const localCtx = (allowed?: string[]) =>
  ({
    userId: "local-user",
    env: { BENTO_MODE: "local", ...(allowed ? { BENTO_LOCAL_ALLOWED_HOSTS: allowed } : {}) },
  }) as unknown as AppContext;

test("local mode answers a loopback Host as the local user, exactly as before", async () => {
  const { app, reached } = guarded(localCtx());
  for (const host of ["localhost:4400", "127.0.0.1:4400", "[::1]:4400", "localhost", "127.0.0.1:51234"]) {
    const res = await app.request("http://127.0.0.1:4400/whoami", { headers: { host } });
    assert.equal(res.status, 200, host);
    assert.deepEqual(await res.json(), { user: "local-user", org: null });
  }
  // An in-process request (tests, app.request) carries no Host header.
  assert.equal((await app.request("/whoami")).status, 200);
  assert.equal(reached(), 6);
});

test("local mode refuses a foreign Host before any route runs", async () => {
  const { app, reached } = guarded(localCtx());
  for (const host of ["rebind.example:4400", "192.168.1.20:4400", "host.docker.internal:4400", "localhost.evil.example"]) {
    for (const method of ["GET", "PATCH"]) {
      const res = await app.request(`http://127.0.0.1:4400/${method === "GET" ? "whoami" : "write"}`, {
        method,
        headers: { host, origin: `http://${host}`, "content-type": "application/json" },
        ...(method === "PATCH" ? { body: "{}" } : {}),
      });
      assert.equal(res.status, 403, `${method} ${host}`);
      assert.deepEqual(await res.json(), { error: LOCAL_HOST_REFUSED });
    }
  }
  assert.equal(reached(), 0, "no handler ran for a refused request");
});

test("a name listed in BENTO_LOCAL_ALLOWED_HOSTS is the local user too", async () => {
  const { app } = guarded(localCtx(["bento.lan"]));
  assert.equal((await app.request("http://bento.lan:4400/whoami", { headers: { host: "bento.lan:4400" } })).status, 200);
  assert.equal((await app.request("http://x/whoami", { headers: { host: "other.lan:4400" } })).status, 403);
});

test("a context without the parsed list (older test contexts) still guards", async () => {
  const ctx = { userId: "local-user", env: { BENTO_MODE: "local" } } as unknown as AppContext;
  const { app } = guarded(ctx);
  assert.equal((await app.request("http://x/whoami", { headers: { host: "rebind.example" } })).status, 403);
  assert.equal((await app.request("http://x/whoami", { headers: { host: "localhost" } })).status, 200);
});

test("multi mode is untouched: the session decides, whatever the Host", async () => {
  let asked = 0;
  const ctx = {
    userId: "local-user",
    env: { BENTO_MODE: "multi", BENTO_LOCAL_ALLOWED_HOSTS: [] },
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          asked++;
          return headers.get("cookie") === "s=1" ? { user: { id: "u1" }, session: { activeOrganizationId: "org-a" } } : null;
        },
      },
    },
  } as unknown as AppContext;
  const { app } = guarded(ctx);
  const signedIn = await app.request("https://app.usebento.ai/whoami", {
    headers: { host: "app.usebento.ai", cookie: "s=1" },
  });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(await signedIn.json(), { user: "u1", org: "org-a" });
  const anonymous = await app.request("https://app.usebento.ai/whoami", { headers: { host: "app.usebento.ai" } });
  assert.equal(anonymous.status, 401);
  assert.equal(asked, 2);
});
