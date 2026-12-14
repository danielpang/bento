import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { SpritesClient } from "@fly/sprites";
import { writeFileCommand } from "@bento/agents";
import { AGENT_BINARIES, TOOLCHAIN_LEGACY_MARKER, TOOLCHAIN_STAMPS } from "./agent-toolchain.js";
import { collectExec, type ExecChunk, type SandboxHandle } from "./driver.js";
import { taskRequest } from "./keep-awake.js";
import { SpriteDriver, spriteExistsWithRetry, spriteName, stagedCommandLine } from "./sprite.js";

/**
 * Provisions a real Fly Sprite and installs the real agent CLIs. Outside
 * `pnpm test`: it costs a machine, and runs on a schedule and on toolchain
 * changes (.github/workflows/sandbox-e2e.yml). Needs both BENTO_SPRITE_E2E=1
 * and SPRITES_TOKEN.
 */
const token = process.env.SPRITES_TOKEN;
const skip = !process.env.BENTO_SPRITE_E2E
  ? "set BENTO_SPRITE_E2E=1 to provision a real sprite"
  : !token
    ? "SPRITES_TOKEN is not set"
    : false;

/**
 * Unique per workflow run, and derivable by the workflow: a cancelled job
 * cannot clean up, so a workflow step deletes the sprite by name
 * (sandbox-e2e.yml).
 */
const runTag = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
  : `local-${Date.now()}`;
const workspaceKey = `e2e-${runTag}`;

/** git on the runner, for building the bundles a swarm's worker is seeded from. */
const exec = promisify(execFile);
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@localhost",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

/** Long: a cold sprite installs ten CLIs and a private Node. */
const PROVISION_TIMEOUT_MS = 25 * 60_000;

const DSH_MOCK_SERVER = `import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  const hasToolResult = body.messages.some((message) => message.role === "tool");
  appendFileSync("/tmp/bento-dsh-requests", JSON.stringify({
    authorization: request.headers.authorization,
    model: body.model,
    hasTools: Array.isArray(body.tools),
    hasToolResult,
  }) + "\\n");
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  if (Array.isArray(body.tools) && !hasToolResult) {
    response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo verified > /workspace/dsh-e2e-marker", description: "verify local tools" }) } }] }, finish_reason: null }] }) + "\\n\\n");
    response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "\\n\\n");
  } else {
    const content = Array.isArray(body.tools) ? "sprite dsh complete" : "title";
    response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + "\\n\\n");
    response.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\\n\\n");
  }
  response.end("data: [DONE]\\n\\n");
}).listen(43123, "127.0.0.1", () => writeFileSync("/tmp/bento-dsh-ready", "ready"));
`;

test("a real sprite ends up with every agent CLI, and heals when one goes missing", { skip }, async (t) => {
  const driver = new SpriteDriver({ token: token!, timeoutMs: PROVISION_TIMEOUT_MS });
  const handle: SandboxHandle = {
    externalId: spriteName(workspaceKey),
    provider: "sprite",
    workdir: "/workspace",
  };
  /**
   * destroy swallows what deleteSprite says, so this client asks the API
   * whether the machine survived. The lookup is retried when aborted and
   * throws when unanswered.
   */
  const client = new SpritesClient(token!, { timeout: 60_000 });
  const exists = () =>
    spriteExistsWithRetry(client, handle.externalId, (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.log(`  sprite lookup failed (${detail}). Retrying.`);
    });

  /**
   * For paths that never reach the asserted teardown. Quiet, because it is
   * usually a second delete.
   */
  let deleted = false;
  t.after(async () => {
    if (deleted) return;
    await driver.destroy(handle);
    // Not asserted: a second failure would bury the first, and the workflow
    // deletes by name anyway.
    const survived = await exists().catch(() => true);
    if (survived) {
      console.error(`the test sprite ${handle.externalId} outlived the test and may still be billed`);
    }
  });

  const said: string[] = [];
  const provision = (agentBinaries?: readonly string[]) =>
    driver.provision({
      projectId: "sprite-e2e",
      workspaceKey,
      hostWorkspacePath: "/unused",
      ...(agentBinaries ? { agentBinaries } : {}),
      onProgress: (message) => {
        said.push(message);
        console.log(`  ${message}`);
      },
    });

  const shell = async (script: string) => {
    const result = await collectExec(driver.exec(handle, ["sh", "-c", script], { timeoutMs: 120_000 }));
    return { ...result, out: result.stdout.trim() };
  };
  const present = async () => {
    const script = AGENT_BINARIES.map((binary) => `command -v ${binary} >/dev/null 2>&1 && echo ${binary}`).join(
      "\n",
    );
    const { out } = await shell(script);
    return out.split("\n").filter(Boolean).sort();
  };

  const expected = [...AGENT_BINARIES].sort();

  /**
   * Removes a CLI from wherever the PATH finds it: the sprite's HOME is not
   * /root, so a list of expected directories misses copies. Bounded.
   */
  const uninstall = (binaries: readonly string[]) =>
    shell(
      binaries
        .map(
          (binary) =>
            `for attempt in 1 2 3 4 5; do\n` +
            `  p=$(command -v ${binary} 2>/dev/null) || break\n` +
            `  rm -f "$p" || break\n` +
            `done`,
        )
        .join("\n"),
    );

  /** A sprite that never came up skips the rest instead of failing five times. */
  let up = false;
  const needsSprite = () => (up ? false : "the sprite never came up");

  await t.test("a cold provision creates the machine and installs the whole set", async () => {
    assert.equal(await exists(), false, "a sprite with this run's name already existed");
    const cold = await provision();
    assert.equal(cold.externalId, handle.externalId);
    assert.equal(await exists(), true, "provisioning returned a handle for a sprite that is not there");
    assert.ok(
      said.some((message) => message.includes("Installing tools")),
      "a brand new sprite should have said it was installing",
    );
    // The failure this whole file exists for: provisioning must not
    // report a CLI it could not install.
    const failed = said.filter((message) => message.includes("Could not install"));
    assert.deepEqual(failed, [], `provisioning could not install every CLI: ${failed.join(" ")}`);
    assert.deepEqual(await present(), expected);
    up = true;
  });

  await t.test("a real sprite accepts a credential-free landing bundle with a head lease", { skip: needsSprite() }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bento-sprite-landing-"));
    try {
      const repo = path.join(root, "repo");
      const seedPath = path.join(root, "seed.bundle");
      await exec("git", ["init", "--quiet", "-b", "main", repo]);
      await writeFile(path.join(repo, "base.txt"), "base\n");
      const identity = {
        ...process.env,
        GIT_AUTHOR_NAME: "Bento test",
        GIT_AUTHOR_EMAIL: "bento@localhost",
        GIT_COMMITTER_NAME: "Bento test",
        GIT_COMMITTER_EMAIL: "bento@localhost",
      };
      await exec("git", ["-C", repo, "add", "."]);
      await exec("git", ["-C", repo, "commit", "--quiet", "-m", "base"], { env: identity });
      await exec("git", ["-C", repo, "bundle", "create", seedPath, "main"]);

      await driver.provision({
        projectId: "sprite-e2e",
        workspaceKey,
        hostWorkspacePath: "/unused",
        agentBinaries: [],
        repositories: [
          {
            name: "landing-e2e",
            cloneUrl: "https://example.invalid/landing-e2e.git",
            baseBranch: "main",
            branch: "swarm/e2e",
            seedBundle: await readFile(seedPath),
          },
        ],
      });

      const made = await shell(
        [
          "cd /workspace/landing-e2e",
          "before=$(git rev-parse HEAD)",
          "git config user.name 'Bento test'",
          "git config user.email 'bento@localhost'",
          "printf 'landed\\n' > landed.txt",
          "git add landed.txt",
          "git commit --quiet -m landed",
          "printf '%s\\n%s\\n' \"$before\" \"$(git rev-parse HEAD)\"",
        ].join(" && "),
      );
      assert.equal(made.exitCode, 0, made.stderr);
      const [before, landedHead] = made.out.split("\n");
      assert.ok(before && landedHead);

      const bundle = await driver.exportRepository(handle, "landing-e2e", "main", { selfContained: true });
      assert.ok(bundle);
      assert.equal(bundle.headSha, landedHead);
      assert.equal((await shell(`git -C /workspace/landing-e2e reset --hard ${before}`)).exitCode, 0);

      const imported = await driver.importRepository(handle, "landing-e2e", bundle, {
        branch: "swarm/e2e",
        expectedHeadSha: before,
      });
      assert.deepEqual(imported, { ok: true, headSha: landedHead });
      const verified = await shell("git -C /workspace/landing-e2e status --porcelain && cat /workspace/landing-e2e/landed.txt");
      assert.equal(verified.exitCode, 0, verified.stderr);
      assert.equal(verified.out, "landed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * `command -v` cannot tell a working binary from one built against a newer
   * libc than the sprite has.
   */
  await t.test("every installed CLI actually runs", { skip: needsSprite() }, async () => {
    const broken: string[] = [];
    for (const binary of AGENT_BINARIES) {
      const { exitCode, stdout, stderr } = await shell(`${binary} --version`);
      if (exitCode !== 0) broken.push(`${binary} (exit ${exitCode}: ${(stderr || stdout).trim().slice(0, 200)})`);
    }
    assert.deepEqual(broken, [], `installed but not runnable: ${broken.join(", ")}`);
  });

  // Configs written under /root were never read: the sprite's HOME is elsewhere.
  await t.test("a home-relative config file lands in the agent's own home", { skip: needsSprite() }, async () => {
    const [, , script] = writeFileCommand({ path: "~/.bento-e2e/probe.json", content: '{"ok":true}' });
    const written = await shell(script!);
    assert.equal(written.exitCode, 0, `could not write the probe: ${written.stderr}`);
    const read = await shell('cat "$HOME/.bento-e2e/probe.json"; rm -rf "$HOME/.bento-e2e"');
    assert.equal(read.exitCode, 0, `the probe is not in $HOME: ${read.stderr}`);
    assert.deepEqual(JSON.parse(read.out), { ok: true });
    // Write and read share one exec; HOME must also be the account's home.
    const home = await shell('printf %s "$HOME"; echo; getent passwd "$(id -un)" | cut -d: -f6');
    const [seen, account] = home.out.split("\n").map((line) => line.trim());
    assert.equal(seen, account, "the exec's HOME must be the account's home, or a harness spawned from a login shell reads elsewhere");
    assert.notEqual(seen, "/root", "a sprite's home is its own user's, which is the whole point of the check");
  });

  /**
   * agy uses a Google login unless settings.json redirects it to the Gemini
   * API, and refuses to start when the setting and key disagree.
   */
  await t.test("agy is provisioned to run on a Gemini API key", { skip: needsSprite() }, async () => {
    const settings = await shell("cat \"$HOME/.gemini/antigravity-cli/settings.json\"");
    assert.equal(settings.exitCode, 0, `agy has no settings file: ${settings.stderr}`);
    assert.deepEqual(JSON.parse(settings.out), { modelProvider: "gemini" });
  });

  await t.test("dsh runs Bento's exact headless profile with local tools", { skip: needsSprite() }, async () => {
    const encoded = Buffer.from(DSH_MOCK_SERVER).toString("base64");
    const staged = await shell(
      [
        "rm -f /tmp/bento-dsh-ready /tmp/bento-dsh-requests /workspace/dsh-e2e-marker",
        `printf '%s' '${encoded}' | base64 -d > /tmp/bento-dsh-mock.mjs`,
      ].join(" && "),
    );
    assert.equal(staged.exitCode, 0, staged.stderr);

    const ran = await shell(
      [
        "/opt/bento/node/bin/node /tmp/bento-dsh-mock.mjs >/tmp/bento-dsh-mock.log 2>&1 & mock=$!",
        "trap 'kill $mock 2>/dev/null || true' EXIT",
        "for attempt in 1 2 3 4 5; do [ -f /tmp/bento-dsh-ready ] && break; sleep 1; done",
        "test -f /tmp/bento-dsh-ready",
        "DSH_MODEL=deepseek-v4-pro DSH_TOOLS_MODE=native DSH_PERMISSION_MODE=danger-full-access DSH_TELEMETRY_DISABLED=1 DEEPSEEK_API_KEY=mock-key DEEPSEEK_BASE_URL=http://127.0.0.1:43123/v1 dsh --profile headless 'verify Bento integration'",
      ].join("; "),
    );
    assert.equal(ran.exitCode, 0, ran.stderr || ran.stdout);
    assert.equal(ran.out, "sprite dsh complete");

    const marker = await shell("cat /workspace/dsh-e2e-marker");
    assert.equal(marker.exitCode, 0, marker.stderr);
    assert.equal(marker.out, "verified", "dsh did not execute its local bash tool");
    const requests = await shell("cat /tmp/bento-dsh-requests");
    assert.equal(requests.exitCode, 0, requests.stderr);
    assert.match(requests.out, /\"authorization\":\"Bearer mock-key\"/);
    assert.match(requests.out, /\"model\":\"deepseek-v4-pro\"/);
    assert.match(requests.out, /\"hasToolResult\":true/);
    await shell("rm -f /workspace/dsh-e2e-marker /tmp/bento-dsh-*");
  });

  /** A headless run depends on `--json` and `--full-access`. */
  await t.test("fx ask exposes the headless flags Bento uses", { skip: needsSprite() }, async () => {
    const help = await shell("fx ask --help");
    assert.equal(help.exitCode, 0, help.stderr);
    const text = `${help.out}\n${help.stderr}`;
    assert.match(text, /--json/);
    assert.match(text, /--full-access/);
    assert.match(text, /--resume/);
  });

  await t.test("installed fx resolves a custom Chat Completions connection", { skip: needsSprite() }, async () => {
    const configured = await shell(
      "tmp=$(mktemp -d); mkdir -p \"$tmp/.fx\"; " +
      "printf '%s' '{\"providers\":{\"bento-test\":{\"protocol\":\"openai-chat-completions\",\"base_url\":\"https://models.example.test/v1\",\"auth\":{\"type\":\"bearer\",\"env\":\"BENTO_CUSTOM_PROVIDER_API_KEY\"}}},\"models\":{\"bento-test\":\"chat-a\"}}' > \"$tmp/.fx/settings.json\"; " +
      "HOME=\"$tmp\" FX_PROVIDER=bento-test FX_MODEL=chat-a BENTO_CUSTOM_PROVIDER_API_KEY=sk-test fx doctor config --json; status=$?; rm -rf \"$tmp\"; exit $status",
    );
    const report = `fx doctor config exited ${configured.exitCode}\nstdout: ${configured.out}\nstderr: ${configured.stderr}`;
    console.log(report);
    const probe = await shell(
      "tmp=$(mktemp -d); mkdir -p \"$tmp/.fx\"; " +
      "printf '%s' '{\"providers\":{\"bento-test\":{\"protocol\":\"openai-chat-completions\",\"base_url\":\"https://models.example.test/v1\",\"auth\":{\"type\":\"bearer\",\"env\":\"BENTO_CUSTOM_PROVIDER_API_KEY\"}}},\"models\":{\"bento-test\":\"chat-a\"}}' > \"$tmp/.fx/settings.json\"; " +
      "fx --version; fx doctor --help; HOME=\"$tmp\" FX_PROVIDER=bento-test FX_MODEL=chat-a BENTO_CUSTOM_PROVIDER_API_KEY=sk-test fx doctor auth --json; echo \"auth exit $?\"; rm -rf \"$tmp\"",
    );
    console.log(`probe: ${probe.out}\n${probe.stderr}`);
    assert.equal(configured.exitCode, 0, report);
    const result = JSON.parse(configured.out) as { model_source?: string; auth?: string; fail_count?: number };
    assert.equal(result.model_source, "bento-test", report);
    assert.equal(result.auth, "configured provider", report);
    assert.equal(result.fail_count, 0, report);
  });

  /**
   * Muse Code's echo provider needs no key and still emits the JSONL envelope
   * the adapter reads.
   */
  await t.test("muse runs headlessly against its credential-free echo provider", { skip: needsSprite() }, async () => {
    const ran = await shell(
      "muse exec --json --yolo --disable-request-user-input --user-input-auto-resolve --provider echo --workspace /workspace 'verify Bento integration'",
    );
    assert.equal(ran.exitCode, 0, ran.stderr || ran.stdout);
    assert.match(ran.out, /run\.terminal\.completed/);
    assert.match(ran.out, /verify Bento integration/);
    assert.match(ran.out, /"kind":\s*"session"/);
  });

  /** Without --unsafe-auto-allow every card would hang on an approval. */
  await t.test("pool exec exposes the headless flags Bento uses", { skip: needsSprite() }, async () => {
    const help = await shell("pool exec --help");
    assert.equal(help.exitCode, 0, help.stderr);
    const text = `${help.out}\n${help.stderr}`;
    assert.match(text, /--unsafe-auto-allow/);
    assert.match(text, /--sandbox/);
    assert.match(text, /-o|json/);
  });

  /**
   * The Node installed to run pi must never be the one a project picks up. A
   * sprite ships its own node at /.sprite/bin, so what `node` resolves to is
   * printed, not asserted.
   */
  await t.test("the private Node stays off the agent's PATH", { skip: needsSprite() }, async () => {
    const { out } = await shell("command -v node || echo absent; command -v npm || echo absent");
    console.log(`  node and npm resolve to: ${out.split("\n").join(", ")}`);
    assert.doesNotMatch(
      out,
      /\/opt\/bento\/node/,
      `the Node installed for pi became the one a project would use: ${out}`,
    );
    assert.equal((await shell("pi --version")).exitCode, 0);
  });

  await t.test("a warm provision does not reinstall anything", { skip: needsSprite() }, async () => {
    said.length = 0;
    const started = Date.now();
    await provision();
    const elapsed = Date.now() - started;
    assert.ok(
      !said.some((message) => message.includes("Installing tools")),
      `a warm sprite should have skipped the install: ${said.join(" | ")}`,
    );
    assert.deepEqual(
      said.filter((message) => message.includes("Could not install")),
      [],
    );
    // Generous: here to catch a reinstall, not to time one.
    assert.ok(elapsed < 3 * 60_000, `a warm provision took ${Math.round(elapsed / 1000)}s`);
  });

  /**
   * The stray directory forces the probe onto a missing path, whose answer
   * (an unmapped "no such file or directory", not ENOENT) only a live API can
   * confirm.
   */
  await t.test("a warm provision sweeps around artifacts and strays, and reaps checkouts", { skip: needsSprite() }, async () => {
    // With a file inside: the live API lists an empty directory as no
    // entries, which the SDK maps to ENOENT.
    const staged = await shell(
      [
        "mkdir -p /workspace/artifacts /workspace/stray /workspace/abandoned/.git",
        "printf 'ref: refs/heads/main\\n' > /workspace/abandoned/.git/HEAD",
        "printf 'kept' > /workspace/artifacts/mockup.html",
      ].join(" && "),
    );
    assert.equal(staged.exitCode, 0, `staging the workspace failed: ${staged.stderr}`);

    await provision();

    const { out } = await shell("for d in artifacts stray abandoned; do [ -d /workspace/$d ] && echo $d; done; cat /workspace/artifacts/mockup.html");
    assert.deepEqual(
      out.split("\n").filter(Boolean),
      ["artifacts", "stray", "kept"],
      "the sweep should keep artifacts and the stray directory, reap the abandoned checkout, and leave artifact files untouched",
    );
    await shell("rm -rf /workspace/stray /workspace/artifacts");
  });

  await t.test("a CLI that goes missing is reinstalled by the next provision", { skip: needsSprite() }, async () => {
    // Genuinely gone, not merely unlinked from one place it can live.
    await uninstall(["opencode"]);
    const removed = await shell("command -v opencode");
    assert.notEqual(removed.exitCode, 0, "opencode should be gone before the provision that restores it");
    assert.deepEqual(
      (await present()).filter((binary) => binary === "opencode"),
      [],
    );

    said.length = 0;
    await provision();
    assert.deepEqual(
      said.filter((message) => message.includes("Could not install")),
      [],
    );
    assert.deepEqual(await present(), expected, "the missing CLI did not come back");
  });

  /**
   * The CLIs are removed first and the sprite itself is asked afterwards,
   * rather than believing the script's report.
   */
  await t.test("a provision installs the agents it was asked for, and no others", { skip: needsSprite() }, async () => {
    await uninstall(["codex", "opencode"]);
    await shell(`rm -f ${TOOLCHAIN_STAMPS}/codex ${TOOLCHAIN_STAMPS}/opencode`);
    const removed = await present();
    assert.deepEqual(
      removed.filter((binary) => binary === "codex" || binary === "opencode"),
      [],
      "the CLIs were not actually removed",
    );

    said.length = 0;
    await provision(["claude", "codex"]);
    assert.deepEqual(
      said.filter((message) => message.includes("Could not install")),
      [],
    );
    const narrowed = await present();
    assert.ok(narrowed.includes("codex"), "an agent this card runs was not installed");
    assert.ok(!narrowed.includes("opencode"), "an agent this card never names was installed anyway");

    // An opencode stage is added to that pipeline.
    said.length = 0;
    await provision(["claude", "codex", "opencode"]);
    assert.deepEqual(
      said.filter((message) => message.includes("Could not install")),
      [],
    );
    assert.deepEqual(await present(), expected, "an agent added to the pipeline later never arrived");
  });

  /**
   * One CLI installs while a repository is checked out: only a machine can
   * say an installer and git do not trip over each other.
   */
  await t.test("a missing agent installs beside a real checkout", { skip: needsSprite() }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bento-sprite-alongside-"));
    try {
      const repo = path.join(root, "repo");
      const seedPath = path.join(root, "seed.bundle");
      const identity = {
        ...process.env,
        GIT_AUTHOR_NAME: "Bento test",
        GIT_AUTHOR_EMAIL: "bento@localhost",
        GIT_COMMITTER_NAME: "Bento test",
        GIT_COMMITTER_EMAIL: "bento@localhost",
      };
      await exec("git", ["init", "--quiet", "-b", "main", repo]);
      await writeFile(path.join(repo, "base.txt"), "base\n");
      await exec("git", ["-C", repo, "add", "."]);
      await exec("git", ["-C", repo, "commit", "--quiet", "-m", "base"], { env: identity });
      await exec("git", ["-C", repo, "bundle", "create", seedPath, "main"]);

      await uninstall(["codex"]);
      await shell(`rm -f ${TOOLCHAIN_STAMPS}/codex; rm -rf /workspace/alongside-e2e`);
      assert.notEqual((await shell("command -v codex")).exitCode, 0, "codex should be gone before the provision that restores it");

      const lines: string[] = [];
      const phases: { phase: string; installed?: boolean }[] = [];
      await driver.provision({
        projectId: "sprite-e2e",
        workspaceKey,
        hostWorkspacePath: "/unused",
        agentBinaries: ["codex"],
        repositories: [
          {
            name: "alongside-e2e",
            cloneUrl: "https://example.invalid/alongside-e2e.git",
            baseBranch: "main",
            branch: "bento/alongside",
            seedBundle: await readFile(seedPath),
          },
        ],
        onProgress: (message) => {
          lines.push(message);
          console.log(`  ${message}`);
        },
        onPhase: ({ phase, installed }) => void phases.push({ phase, ...(installed !== undefined ? { installed } : {}) }),
      });

      assert.deepEqual(lines.filter((message) => message.includes("Could not install")), []);
      assert.ok(lines.includes("Installing tools."));
      assert.equal((await shell("codex --version")).exitCode, 0, "the agent this stage runs did not arrive");
      assert.equal((await shell("git -C /workspace/alongside-e2e rev-parse --abbrev-ref HEAD")).out, "bento/alongside");
      assert.deepEqual(phases.find((timing) => timing.phase === "install"), { phase: "install", installed: true });

      // And the stage after it, on the same agent, is the one round trip.
      lines.length = 0;
      phases.length = 0;
      await driver.provision({
        projectId: "sprite-e2e",
        workspaceKey,
        hostWorkspacePath: "/unused",
        agentBinaries: ["codex"],
        onProgress: (message) => void lines.push(message),
        onPhase: ({ phase, installed }) => void phases.push({ phase, ...(installed !== undefined ? { installed } : {}) }),
      });
      assert.deepEqual(lines, ["Starting sandbox."], lines.join(" | "));
      assert.deepEqual(phases.find((timing) => timing.phase === "install"), { phase: "install", installed: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * What a TOOLCHAIN_VERSION bump looks like: the marker is gone, so the
   * whole set installs again.
   */
  await t.test("a version bump reinstalls the set and leaves nothing missing", { skip: needsSprite() }, async () => {
    const forget = `rm -rf ${TOOLCHAIN_STAMPS} ${TOOLCHAIN_LEGACY_MARKER}`;
    assert.equal((await shell(`${forget}; test ! -d ${TOOLCHAIN_STAMPS}`)).exitCode, 0);

    said.length = 0;
    await provision();
    assert.ok(
      said.some((message) => message.includes("Installing tools")),
      "a bumped marker should install rather than skip",
    );
    const failed = said.filter((message) => message.includes("Could not install"));
    assert.deepEqual(failed, [], `a bump left a CLI uninstalled: ${failed.join(" ")}`);
    assert.deepEqual(await present(), expected);
    const stamped = await shell(`ls ${TOOLCHAIN_STAMPS} 2>/dev/null | sort | tr '\\n' ' '`);
    assert.equal(stamped.out, expected.join(" "), "the bump did not stamp every CLI it reinstalled");
  });

  /**
   * With api.github.com blocked, a provision must still install the full set.
   * A failure names a CLI whose installer asks GitHub which release is
   * latest, and wants opencode's fix: fetch the release, do not ask.
   */
  await t.test("every CLI installs with the GitHub API unreachable", { skip: needsSprite() }, async () => {
    const blackhole = "printf '127.0.0.1 api.github.com\\n' >> /etc/hosts";
    const restore = "sed -i '/api.github.com/d' /etc/hosts";
    try {
      assert.equal((await shell(blackhole)).exitCode, 0);
      // Confirm the block took, so a pass is not a test that blocked nothing.
      const reachable = await shell("curl -fsS -m 10 https://api.github.com/ >/dev/null 2>&1");
      assert.notEqual(reachable.exitCode, 0, "api.github.com was still reachable, so this proved nothing");

      // Every CLI and the marker gone. pi's private Node stays: it comes from
      // npm, not GitHub.
      await uninstall(AGENT_BINARIES);
      await shell(`rm -rf ${TOOLCHAIN_STAMPS} ${TOOLCHAIN_LEGACY_MARKER}`);
      assert.deepEqual(await present(), [], "the CLIs were not actually removed");

      said.length = 0;
      await provision();
      const failed = said.filter((message) => message.includes("Could not install"));
      assert.deepEqual(failed, [], `these CLIs cannot be installed without the GitHub API: ${failed.join(" ")}`);
      assert.deepEqual(await present(), expected);
    } finally {
      await shell(restore);
    }
  });

  /**
   * The request shapes came from documentation and a wrong one fails
   * silently, so the production builder is run against the real management
   * socket.
   */
  await t.test("the management socket accepts the requests that hold a sandbox awake", { skip: needsSprite() }, async () => {
    const name = "bento-e2e-probe";
    const listed = async () => (await shell(taskRequest("GET", "/v1/tasks"))).out;

    const registered = await shell(taskRequest("POST", "/v1/tasks", { name, expire: "5m" }));
    assert.equal(
      registered.exitCode,
      0,
      `the sandbox refused the registration that keeps it awake: ${registered.stderr || registered.out}`,
    );
    assert.match(await listed(), new RegExp(name), "the task was accepted but is not held");

    // Renewal carries a hold past the platform's per task cap.
    const renewed = await shell(taskRequest("PUT", `/v1/tasks/${name}`, { expire: "5m" }));
    assert.equal(renewed.exitCode, 0, `the sandbox refused a renewal: ${renewed.stderr || renewed.out}`);

    // Without release a machine bills until the task expires.
    const released = await shell(taskRequest("DELETE", `/v1/tasks/${name}`));
    assert.equal(released.exitCode, 0, `the sandbox refused to release the hold: ${released.stderr || released.out}`);
    assert.doesNotMatch(await listed(), new RegExp(name), "the hold outlived the release that was supposed to drop it");
  });

  /**
   * A command silent for longer than any plausible idle window, as an agent
   * is while a model thinks. Without a hold the machine pauses and the
   * process dies.
   */
  await t.test("a command that goes quiet outlives the sandbox's idle window", { skip: needsSprite() }, async () => {
    const quiet = 150;
    const started = Date.now();
    const result = await collectExec(
      driver.exec(handle, ["sh", "-c", `sleep ${quiet}; echo survived`], { timeoutMs: 5 * 60_000 }),
    );
    const elapsed = Math.round((Date.now() - started) / 1000);
    console.log(`  ${quiet}s of silence took ${elapsed}s and exited ${result.exitCode}`);

    assert.equal(
      result.exitCode,
      0,
      `a command that said nothing for ${quiet}s did not survive it: ${result.stderr.trim()}`,
    );
    assert.match(result.stdout, /survived/);
    // Either means the hold is not holding, whatever the exit code says.
    assert.doesNotMatch(result.stderr, /went to sleep/);
    assert.doesNotMatch(result.stderr, /closed before the command reported an exit/);
  });

  /**
   * Fly's edge refuses an exec URL past roughly 64KB, so such a command is
   * staged in a launcher. Sized well past the line, so the test fails when
   * staging stops, not when the limit moves.
   */
  await t.test("a command that does not fit the exec URL still runs, with its environment", { skip: needsSprite() }, async () => {
    const payload = "<section class=\"hub\">{ color: #fff; }</section>\n".repeat(2_000);
    const sessionKey = "e2e-staged";
    const launcher = `/tmp/bento-exec-${sessionKey}.sh`;
    const result = await collectExec(
      driver.exec(handle, ["sh", "-c", 'printf %s "$1" | wc -c; printf %s "$BENTO_E2E_STAGED"', "_", payload], {
        env: { BENTO_E2E_STAGED: "it's here" },
        sessionKey,
        timeoutMs: 120_000,
      }),
    );
    assert.equal(result.exitCode, 0, result.stderr.trim());
    assert.match(result.stdout, new RegExp(`^\\s*${payload.length}\\s*it's here$`));
    assert.doesNotMatch(result.stderr, /did not accept the exec connection/);
    // The launcher must not outlive the run. The SDK's exists() throws on a
    // missing path rather than answering false.
    const left = await client
      .sprite(handle.externalId)
      .filesystem("/")
      .exists(launcher)
      .catch((err: unknown) => {
        if (/no such file|not found/i.test(err instanceof Error ? err.message : String(err))) return false;
        throw err;
      });
    assert.equal(left, false, `${launcher} is still on the sprite`);
  });

  /**
   * The sprite lists the process that is running, not the argv it was given,
   * and every reattach, handshake retry and HTTP kill depends on that
   * listing.
   */
  await t.test("a staged command's session is listed by a line the driver looks for", { skip: needsSprite() }, async () => {
    const sessionKey = "e2e-staged-listing";
    const pending = collectExec(
      driver.exec(handle, ["sleep", "20"], {
        // What pushes it over the line: the environment rides the same URL.
        env: { BENTO_E2E_PAYLOAD: "<p>".repeat(20_000) },
        sessionKey,
        timeoutMs: 120_000,
      }),
    );
    const sprite = client.sprite(handle.externalId);
    const findable = (command: string) =>
      [stagedCommandLine(sessionKey), "sleep"].some((line) => command === line || command.startsWith(`${line} `));
    let listedAs: string[] = [];
    for (let i = 0; i < 15 && !listedAs.some(findable); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      listedAs = (await sprite.listSessions()).map((session) => session.command);
    }
    console.log(`  the sprite lists the staged command as: ${listedAs.join(" | ")}`);
    assert.ok(
      listedAs.some(findable),
      `no listed session matches the launcher's line or the command's first word; the sprite lists: ${listedAs.join(" | ")}`,
    );
    const result = await pending;
    assert.equal(result.exitCode, 0, result.stderr.trim());
  });

  /**
   * A lease hand-off (apps/server run-ownership.ts): the disowned process
   * keeps consuming while the adopter attaches. A second attach must not
   * disturb the first, and the process must run until it is done.
   */
  await t.test("two readers attached to one exec session both see it run to its end", { skip: needsSprite() }, async () => {
    /*
     * One process for its whole life: a shell script would be listed as
     * whichever child it was in.
     */
    const argv = ["sleep", "12"];
    const sessionKey = "e2e-two-readers";
    let originalDone = false;
    const original = collectExec(driver.exec(handle, argv, { sessionKey, timeoutMs: 120_000 })).then((result) => {
      originalDone = true;
      return result;
    });

    // Attach a second reader the way an adopting server does.
    const sprite = client.sprite(handle.externalId);
    let attached: AsyncIterable<ExecChunk> | null = null;
    let listed: string[] = [];
    for (let i = 0; i < 8 && !attached; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      listed = (await sprite.listSessions()).map((session) => session.command);
      attached = await driver.attach(handle, argv, { sessionKey, timeoutMs: 120_000 });
    }
    assert.ok(attached, `the adopter found the running session and attached to it; the sprite lists: ${listed.join(" | ")}`);
    assert.equal(originalDone, false, "the second reader attached while the process was still running");

    const adopter = collectExec(attached);
    const [first, second] = await Promise.all([original, adopter]);
    console.log(`  original reader: exit ${first.exitCode}; adopting reader: exit ${second.exitCode}`);
    assert.equal(first.exitCode, 0, "the first reader saw the process run to completion");
    assert.equal(second.exitCode, 0, "and so did the second: attaching did not end or disturb it");
  });

  /*
   * The leftover agent check: an attach by command alone finds a running
   * agent, aborting it stops it, and a finished one is never found.
   */
  await t.test("an attach by command finds only a live session, and aborting it stops the process", { skip: needsSprite() }, async () => {
    const finished = await collectExec(driver.exec(handle, ["true"], { timeoutMs: 60_000 }));
    assert.equal(finished.exitCode, 0);
    assert.equal(await driver.attach(handle, ["true"]), null, "a finished command is not a leftover");

    const original = collectExec(driver.exec(handle, ["sleep", "300"], { timeoutMs: 600_000 }));
    const controller = new AbortController();
    let attached: AsyncIterable<ExecChunk> | null = null;
    for (let i = 0; i < 8 && !attached; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      attached = await driver.attach(handle, ["sleep"], { signal: controller.signal, timeoutMs: 60_000 });
    }
    assert.ok(attached, "the running command is found by its first word");
    controller.abort();
    await collectExec(attached);
    await original;
    assert.equal(await driver.attach(handle, ["sleep"]), null, "nothing is left once it was stopped");
  });

  /**
   * A worker provisioned from bundles: a seed of the base branch, an
   * incremental bundle of the swarm's unpushed branch, and its own work
   * exported as a third. On the same sprite as everything above, because the
   * workflow's cleanup deletes one name.
   */
  await t.test("a worker seeded from bundles lands its work back out", { skip: needsSprite() }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bento-swarm-seed-"));
    try {
      const origin = path.join(root, "origin");
      await git(root, ["init", "--quiet", "-b", "main", origin]);
      await writeFile(path.join(origin, "totals.ts"), "export const total = 0;\n");
      await git(origin, ["add", "."]);
      await git(origin, ["commit", "--quiet", "-m", "base"]);
      const baseSha = (await git(origin, ["rev-parse", "HEAD"])).trim();

      const seedPath = path.join(root, "seed.bundle");
      await git(origin, ["bundle", "create", seedPath, "main"]);

      /*
       * A commit the remote has never seen, as an incremental bundle whose
       * prerequisite is the base commit above.
       */
      await git(origin, ["checkout", "--quiet", "-b", "swarm/e2e"]);
      await writeFile(path.join(origin, "totals.ts"), "export const total = 1;\n");
      await git(origin, ["commit", "--quiet", "-am", "Line item totals"]);
      const swarmSha = (await git(origin, ["rev-parse", "HEAD"])).trim();
      const startPath = path.join(root, "start.bundle");
      // The shape exportRepository writes: HEAD, not the branch name.
      await git(origin, ["bundle", "create", startPath, "HEAD", `^${baseSha}`]);
      await git(origin, ["checkout", "--quiet", "main"]);

      await driver.provision({
        projectId: "sprite-e2e",
        workspaceKey,
        hostWorkspacePath: "/unused",
        repositories: [
          {
            name: "app",
            branch: "swarm/e2e-aaaaaaaa",
            baseBranch: "main",
            seedBundle: await readFile(seedPath),
            startBundle: { branch: "swarm/e2e", data: await readFile(startPath) },
          },
        ],
        onProgress: (message) => console.log(`  ${message}`),
      });

      /*
       * Cut from the swarm's head, not the base, or it would conflict with
       * every leaf that landed before it.
       */
      const head = await shell("cd /workspace/app && git rev-parse HEAD");
      assert.equal(head.out, swarmSha, "the worker did not start from the swarm's branch");
      const file = await shell("cd /workspace/app && cat totals.ts");
      assert.equal(file.out, "export const total = 1;", "and the landed leaf's work is not in its checkout");
      const branch = await shell("cd /workspace/app && git rev-parse --abbrev-ref HEAD");
      assert.equal(branch.out, "swarm/e2e-aaaaaaaa", "the worker is not on its own branch");

      const committed = await shell(
        [
          "cd /workspace/app",
          "printf 'export const total = 2;\\n' > totals.ts",
          "git add totals.ts",
          "git -c user.name=Worker -c user.email=w@localhost commit --quiet -m 'Round the total' -m 'Bento-Task: 11111111-2222-3333-4444-555555555555'",
          "git rev-parse HEAD",
        ].join("\n"),
      );
      assert.equal(committed.exitCode, 0, `the worker could not commit: ${committed.stderr || committed.out}`);

      /* Incremental against the swarm's branch, so only this leaf's commit travels. */
      const exported = await driver.exportRepository(handle, "app", "swarm/e2e");
      assert.ok(exported, "the worker's commit did not come back out of the machine");
      assert.equal(exported!.headSha, committed.out.split("\n").at(-1)!.trim());
      assert.equal(exported!.baseSha, swarmSha, "the export is against the base, not the swarm's branch");

      // The bundle must apply onto the branch it says it is based on.
      const landing = path.join(root, "landing.bundle");
      await writeFile(landing, exported!.data);
      await git(origin, ["checkout", "--quiet", "swarm/e2e"]);
      await git(origin, ["bundle", "verify", landing]);
      await git(origin, ["fetch", "--quiet", landing, "HEAD"]);
      const fetched = (await git(origin, ["rev-parse", "FETCH_HEAD^{commit}"])).trim();
      assert.equal(fetched, exported!.headSha, "what the bundle carried is not the commit it declared");
      assert.equal(
        (await git(origin, ["show", `${fetched}:totals.ts`])).trim(),
        "export const total = 2;",
        "the worker's change did not survive the trip out",
      );
      assert.match(
        await git(origin, ["log", "-1", "--format=%B", fetched]),
        /Bento-Task: 11111111-2222-3333-4444-555555555555/,
        "the trailer the merge queue matches on did not survive either",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * destroy swallows what the API says and a leaked sprite is billed, so
   * deletion is asserted, as a subtest so a failure turns the run red.
   */
  await t.test("the sprite is deleted afterwards", { skip: needsSprite() }, async () => {
    await driver.destroy(handle);
    deleted = true;

    // Deletion is not instant, so this asks for a bounded while before
    // calling it a leak.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (!(await exists())) return;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    assert.fail(`${handle.externalId} still exists a minute after it was deleted, and is still being billed`);
  });
});
