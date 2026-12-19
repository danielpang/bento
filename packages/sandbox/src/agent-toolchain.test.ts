import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_BINARIES,
  AGENT_CLI_BINARIES,
  AGENT_TOOLCHAIN_SCRIPT,
  TOOLCHAIN_LEGACY_MARKER,
  TOOLCHAIN_STAMPS,
  TOOLCHAIN_VERSION,
  agentToolchainScript,
  toolchainBinaries,
  toolchainCheck,
  toolchainCheckScript,
  toolchainMissing,
} from "./agent-toolchain.js";

const dockerfile = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../infra/sandbox-image/Dockerfile",
);

/** The Docker image and the sprite script both install the CLIs and must not drift. */
test("the Docker image installs every CLI the Sprite script does", async () => {
  const image = await readFile(dockerfile, "utf8");
  for (const binary of AGENT_BINARIES) {
    assert.match(image, new RegExp(binary), `the sandbox image never mentions ${binary}`);
  }
});

/** A sandbox has git and no project runtime. pi's private Node is off the PATH. */
test("the toolchain installs git and keeps its private Node off the PATH", () => {
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /packages="\$packages git"/);
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /\/opt\/bento\/node/);
  // Each mention is the install itself or the shim scoping it to one process.
  for (const line of AGENT_TOOLCHAIN_SCRIPT.split("\n")) {
    if (!line.includes("/opt/bento/node/bin") || line.trim().startsWith("#")) continue;
    assert.match(
      line,
      /PATH=\/opt\/bento\/node\/bin:\$PATH|\/opt\/bento\/node\/bin\/(node|npm)|-x \/opt\/bento\/node\/bin\/node|mkdir/,
      `unexpected use of the private Node: ${line}`,
    );
  }
  assert.doesNotMatch(AGENT_TOOLCHAIN_SCRIPT, /export PATH=.*opt\/bento\/node/);
});

test("dsh is pinned, configured, and initialized for headless sandbox use", async () => {
  assert.equal(TOOLCHAIN_VERSION, 3, "adding dsh must not stampede warm machines with a version bump");
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /@deepseek-ai\/dsh@0\.1\.1-rc\.2/);
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /@deepseek-ai\/cordis-plugin-hmr@1\.0\.17/);
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /version_below "\$ver" "1\.14\.24"/);
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /version_below "\$ver" "0\.70\.1"/);
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /dsh-hmr-pin/);
    assert.match(AGENT_TOOLCHAIN_SCRIPT, /bento-wait-for-hmr/);

  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-dsh-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.equal(
      readFileSync(path.join(root, "opt/bento/dsh-home/cordis.patch.yml"), "utf8"),
      `- id: agent-default-model
  config:
    provider: deepseek-official
    model: !!js process.env.DSH_MODEL
- id: tool-web
  disabled: true
`,
    );
    assert.match(readFileSync(path.join(root, "npm-installs"), "utf8"), /^@deepseek-ai\/dsh@0\.1\.1-rc\.2$/m);
    assert.match(readFileSync(path.join(root, "npm-installs"), "utf8"), /^@deepseek-ai\/cordis-plugin-hmr@1\.0\.17$/m);
    assert.equal(readFileSync(path.join(root, "opt/bento/dsh-hmr-pin"), "utf8").trim(), "1.0.17+wait");
    assert.equal(
      readFileSync(path.join(root, "dsh-runs"), "utf8").trim(),
      "deepseek-v4-pro|danger-full-access|1|--profile headless --dump-config",
    );
    const shim = readFileSync(path.join(root, "usr/local/bin/dsh"), "utf8");
    assert.match(shim, /mktemp -d /);
    assert.match(shim, /dsh-runs\/XXXXXX/);
    assert.match(shim, /cp -a /);
    const probe = spawnSync(path.join(root, "usr/local/bin/dsh"), ["hello"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: path.join(root, "home") },
    });
    assert.equal(probe.status, 0, probe.stderr);
    const homes = readdirSync(path.join(root, "opt/bento/dsh-runs"));
    assert.equal(homes.length, 1, `expected one per-run home, got ${homes.join(" ")}`);
    assert.equal(
      readFileSync(path.join(root, "opt/bento/dsh-runs", homes[0], "cordis.patch.yml"), "utf8"),
      readFileSync(path.join(root, "opt/bento/dsh-home/cordis.patch.yml"), "utf8"),
    );

    const image = await readFile(dockerfile, "utf8");
    for (const required of [
      "BENTO_NODE_VERSION=22.22.2",
      "@deepseek-ai/dsh@0.1.1-rc.2",
      "@deepseek-ai/cordis-plugin-hmr@1.0.17",
      "1.0.17+wait",
      "bento-wait-for-hmr",
      "/opt/bento/dsh-hmr-pin",
      "exec /opt/bento/dsh/bin/dsh",
      "for tool in agy claude codex cursor-agent dsh fx muse opencode pi pool",
      "model: !!js process.env.DSH_MODEL",
      "provider: deepseek-official",
      "DSH_PERMISSION_MODE=danger-full-access",
      "DSH_TELEMETRY_DISABLED=1",
      "dsh --profile headless --dump-config",
    ]) {
      assert.ok(image.includes(required), `the Docker image is missing ${required}`);
    }
    for (const required of [
      "mkdir -p /opt/bento/dsh-runs",
      "mktemp -d /opt/bento/dsh-runs/XXXXXX",
      "cp -a /opt/bento/dsh-home/.",
      "DSH_HOME=/opt/bento/dsh-home DSH_MODEL=deepseek-v4-pro",
    ]) {
      assert.ok(AGENT_TOOLCHAIN_SCRIPT.includes(required), `the Sprite script is missing ${required}`);
      assert.ok(image.includes(required), `the Docker image is missing ${required}`);
    }
    assert.doesNotMatch(image, /ENV PATH=.*\/opt\/bento\/node/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Adding muse must not bump TOOLCHAIN_VERSION: a warm sprite installs just muse. */
test("adding muse does not bump TOOLCHAIN_VERSION", async () => {
  assert.equal(TOOLCHAIN_VERSION, 3, "adding muse must not stampede warm machines with a version bump");
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /https:\/\/dev\.meta\.ai\/install\.sh/);
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /MUSE_NO_MODIFY_PATH=1/);
  const image = await readFile(dockerfile, "utf8");
  assert.ok(image.includes("https://dev.meta.ai/install.sh"), "the Docker image never installs muse");
  assert.ok(image.includes("MUSE_NO_MODIFY_PATH=1"), "the Docker image rewrites shell rc files");
  assert.ok(
    image.includes("for tool in agy claude codex cursor-agent dsh fx muse opencode pi pool"),
    "the Docker image PATH check never mentions muse",
  );
});

/** Adding fx must not bump TOOLCHAIN_VERSION: a warm sprite installs just fx. */
test("adding fx does not bump TOOLCHAIN_VERSION", async () => {
  assert.equal(TOOLCHAIN_VERSION, 3, "adding fx must not stampede warm machines with a version bump");
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /https:\/\/fx\.sh\/setup\.sh/);
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /fx" upgrade --channel dev --json/);
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /FX_CUSTOM_MARKER=\/opt\/bento\/fx-custom-connections/);
  assert.match(AGENT_TOOLCHAIN_SCRIPT, /FX_INSTALL_DIR=/);
  const image = await readFile(dockerfile, "utf8");
  assert.ok(image.includes("https://fx.sh/setup.sh"), "the Docker image never installs fx");
  assert.ok(image.includes("upgrade --channel dev --json"), "the Docker image needs fx custom connections");
  assert.ok(image.includes("FX_INSTALL_DIR="), "the Docker image lets the installer pick its own bin dir");
  assert.ok(
    image.includes("for tool in agy claude codex cursor-agent dsh fx muse opencode pi pool"),
    "the Docker image PATH check never mentions fx",
  );
});

test("a warm machine upgrades only fx when custom connections are missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-fx-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.equal(sandbox.run().status, 0);
    const marker = path.join(root, "opt/bento/fx-custom-connections");
    assert.equal(existsSync(marker), true);
    rmSync(marker);
    const upgraded = sandbox.run();
    assert.equal(upgraded.status, 0, upgraded.stderr);
    assert.deepEqual(sandbox.fetched(), ["https://fx.sh/setup.sh"]);
    assert.equal(existsSync(marker), true);
    assert.deepEqual(toolchainMissing(upgraded.stdout), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A sandbox cannot sign in to Google, so `modelProvider: "gemini"` must be on
 * disk before the first run. Written only when absent: a mounted read only
 * ~/.gemini decides for itself.
 */
test("agy is installed with the settings that make an API key its credential", async () => {
  const image = await readFile(dockerfile, "utf8");
  for (const required of [
    "https://antigravity.google/cli/install.sh",
    '{ "modelProvider": "gemini" }',
  ]) {
    assert.ok(AGENT_TOOLCHAIN_SCRIPT.includes(required), `the Sprite script is missing ${required}`);
    assert.ok(image.includes(required), `the Docker image is missing ${required}`);
  }

  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-agy-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    const first = sandbox.run();
    assert.equal(first.status, 0, first.stderr);
    const settings = path.join(root, "home/.gemini/antigravity-cli/settings.json");
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { modelProvider: "gemini" });

    // An existing settings file is left as it was.
    writeFileSync(settings, '{ "modelProvider": "signed-in" }');
    rmSync(path.join(root, "usr/local/bin/agy"), { force: true });
    rmSync(path.join(root, "home/.local/bin/agy"), { force: true });
    const second = sandbox.run();
    assert.equal(second.status, 0, second.stderr);
    assert.ok(sandbox.published().includes("agy"), "agy was not reinstalled after being removed");
    assert.equal(readFileSync(settings, "utf8"), '{ "modelProvider": "signed-in" }');

    // Its own directory is searched too, in case the installer moves from
    // ~/.local/bin.
    rmSync(path.join(root, "usr/local/bin/agy"), { force: true });
    rmSync(path.join(root, "home/.local/bin/agy"), { force: true });
    mkdirSync(path.join(root, "home/.antigravity/bin"), { recursive: true });
    writeFileSync(path.join(root, "home/.antigravity/bin/agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const third = sandbox.run();
    assert.equal(third.status, 0, third.stderr);
    assert.deepEqual(toolchainMissing(third.stdout), [], "agy in its own directory was not put on the PATH");
    assert.deepEqual(sandbox.fetched(), [], "a binary already on the machine must not be downloaded again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** `curl | sh` hides a failed download, so installers are fetched, then run. */
test("no installer is piped straight into a shell", async () => {
  assert.doesNotMatch(AGENT_TOOLCHAIN_SCRIPT, /curl[^\n]*\|\s*(ba)?sh/);
  assert.doesNotMatch(await readFile(dockerfile, "utf8"), /curl[^\n]*\|\s*(ba)?sh/);
});

test("the script parses as POSIX sh", () => {
  const check = spawnSync("sh", ["-n"], { input: AGENT_TOOLCHAIN_SCRIPT, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("the missing line names the CLIs that are not there, and nothing when they all are", () => {
  assert.deepEqual(toolchainMissing("bento-toolchain-missing: opencode pi \n"), ["opencode", "pi"]);
  assert.deepEqual(toolchainMissing("some other output\n"), []);
});

/**
 * The marker bug: a sandbox that lost one installer skipped it on every later
 * provision. Run for real against stub installers under a temporary root.
 */
test("an installer that fails once is retried on the next provision, and the rest are not", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-"));
  try {
    const sandbox = new ToolchainSandbox(root);

    // First provision, with both of opencode's routes down.
    sandbox.breaks("opencode", "opencode-release");
    const first = sandbox.run();
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(toolchainMissing(first.stdout), ["opencode"]);
    assert.match(first.stderr, /opencode install failed/);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "pi", "pool"]);
    // Three tries per route, the release first.
    assert.equal(sandbox.fetched().filter((url) => url.includes("releases/latest/download/opencode-")).length, 3);
    assert.equal(sandbox.fetched().filter((url) => url === "https://opencode.ai/install").length, 3);

    // Second provision, both reachable: only the missing CLI is fetched.
    sandbox.breaks();
    const second = sandbox.run();
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(toolchainMissing(second.stdout), []);
    // One fetch, the release, which needs no API.
    assert.equal(sandbox.fetched().length, 1);
    assert.match(sandbox.fetched()[0] ?? "", /releases\/latest\/download\/opencode-linux-/);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);

    const third = sandbox.run();
    assert.equal(third.status, 0, third.stderr);
    assert.deepEqual(sandbox.fetched(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine upgrades an old private Node while installing only missing dsh", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-node-upgrade-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    // This fixture contains an x64 archive, including when tests run on an ARM Mac.
    writeFileSync(path.join(root, "stubs/uname"), "#!/bin/sh\nprintf 'x86_64\\n'\n", { mode: 0o755 });
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    rmSync(path.join(root, "opt/bento/dsh"), { recursive: true, force: true });
    rmSync(path.join(root, "usr/local/bin/dsh"), { force: true });
    const node = path.join(root, "opt/bento/node/bin/node");
    writeFileSync(node, "#!/bin/sh\nprintf 'v22.14.0\\n'\n");
    chmodSync(node, 0o755);

    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.fetched(), [
      "https://nodejs.org/dist/v22.22.2/node-v22.22.2-linux-x64.tar.xz",
    ]);
    assert.equal(spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim(), "v22.22.2");
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine keeps a newer dsh-compatible private Node", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-node-current-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    rmSync(path.join(root, "opt/bento/dsh"), { recursive: true, force: true });
    rmSync(path.join(root, "usr/local/bin/dsh"), { force: true });
    const node = path.join(root, "opt/bento/node/bin/node");
    writeFileSync(node, "#!/bin/sh\nprintf 'v24.3.0\\n'\n");
    chmodSync(node, 0o755);

    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.fetched(), []);
    assert.equal(spawnSync(node, ["--version"], { encoding: "utf8" }).stdout.trim(), "v24.3.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine reinstalls only opencode when it is too old for native DeepSeek", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-opencode-stale-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    writeCliVersion(path.join(root, "home/.opencode/bin/opencode"), "1.10.0");
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.equal(sandbox.fetched().length, 1);
    assert.match(sandbox.fetched()[0] ?? "", /releases\/latest\/download\/opencode-linux-/);
    assert.equal(
      spawnSync(path.join(root, "home/.opencode/bin/opencode"), ["--version"], { encoding: "utf8" }).stdout.trim(),
      "99.0.0",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine reinstalls only pi when it is too old for native DeepSeek", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-pi-stale-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    writeCliVersion(path.join(root, "opt/bento/pi/bin/pi"), "0.50.0");
    rmSync(path.join(root, "npm-installs"), { force: true });
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.fetched(), []);
    const installs = readFileSync(path.join(root, "npm-installs"), "utf8");
    assert.match(installs, /@earendil-works\/pi-coding-agent/);
    assert.doesNotMatch(installs, /dsh/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine reinstalls dsh when the HMR plugin pin is missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-dsh-hmr-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);
    rmSync(path.join(root, "opt/bento/dsh-hmr-pin"));
    rmSync(path.join(root, "npm-installs"), { force: true });
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    const installs = readFileSync(path.join(root, "npm-installs"), "utf8");
    assert.match(installs, /@deepseek-ai\/dsh@0\.1\.1-rc\.2/);
    assert.match(installs, /@deepseek-ai\/cordis-plugin-hmr@1\.0\.17/);
    assert.doesNotMatch(installs, /pi-coding-agent/);
    assert.equal(readFileSync(path.join(root, "opt/bento/dsh-hmr-pin"), "utf8").trim(), "1.0.17+wait");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine reinstalls only dsh when the installed pin does not match", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-dsh-stale-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    writeCliVersion(path.join(root, "opt/bento/dsh/bin/dsh"), "0.1.0");
    rmSync(path.join(root, "npm-installs"), { force: true });
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.fetched(), []);
    const installs = readFileSync(path.join(root, "npm-installs"), "utf8");
    assert.match(installs, /@deepseek-ai\/dsh@0\.1\.1-rc\.2/);
    assert.doesNotMatch(installs, /pi-coding-agent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a warm machine with current opencode, pi, and dsh versions fetches nothing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-current-clis-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);
    const result = sandbox.run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(sandbox.fetched(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * opencode's installer asks api.github.com for the latest release, which is
 * rate limited for an hour at a time on a shared address.
 * /releases/latest/download needs no API.
 */
test("opencode comes from its release, never asking which version that is", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-release-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    // The installer is down. Nothing should notice.
    sandbox.breaks("opencode");
    const result = sandbox.run();

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);
    assert.ok(
      sandbox.fetched().some((url) => url.includes("releases/latest/download/opencode-linux-")),
      `the release was never fetched: ${sandbox.fetched().join(" ")}`,
    );
    // Not consulted at all: only the installer can be rate limited.
    assert.ok(
      !sandbox.fetched().includes("https://opencode.ai/install"),
      "the rate limited installer was fetched on the ordinary path",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The installer is the fallback for when upstream moves the release. */
test("opencode falls back to its installer when the release download is gone", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-moved-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    sandbox.breaks("opencode-release");
    const result = sandbox.run();

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);
    assert.ok(sandbox.fetched().includes("https://opencode.ai/install"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A bump makes every warm sandbox reinstall at once, which invites
 * throttling. A CLI that loses its install then must still be retried.
 */
test("a bump reinstalls the set, and still retries a CLI the bump could not install", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-bump-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    // A machine that never got opencode, with both routes down.
    sandbox.breaks("opencode", "opencode-release");
    const first = sandbox.run();
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(toolchainMissing(first.stdout), ["opencode"]);

    // The bump, with opencode still unreachable.
    const bumped = sandbox.runAfterVersionBump();
    assert.equal(bumped.status, 0, bumped.stderr);
    // A bump reinstalls the whole set: present CLIs may be too old.
    for (const installer of ["claude", "codex", "opencode", "cursor", "poolside", "meta.ai"]) {
      assert.ok(
        sandbox.fetched().some((url) => url.includes(installer)),
        `a bump did not reinstall ${installer}: ${sandbox.fetched().join(" ")}`,
      );
    }
    assert.deepEqual(toolchainMissing(bumped.stdout), ["opencode"]);
    // A bump that fails halfway keeps the working CLIs.
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "pi", "pool"]);

    // The new marker on disk must not end the script while a CLI is absent.
    sandbox.breaks();
    const after = sandbox.runAfterVersionBump();
    assert.equal(after.status, 0, after.stderr);
    assert.deepEqual(toolchainMissing(after.stdout), []);
    assert.equal(after.status, 0);
    assert.equal(sandbox.fetched().length, 1);
    assert.match(sandbox.fetched()[0] ?? "", /releases\/latest\/download\/opencode-linux-/);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A deliberate limit: a CLI the reinstall cannot reach keeps its old copy,
 * unnoticed. Every tool is still either there or reported.
 */
test("a bump that cannot reach a CLI keeps the copy the machine already had", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-stale-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    sandbox.breaks("opencode", "opencode-release");
    const bumped = sandbox.runAfterVersionBump();
    assert.equal(bumped.status, 0, bumped.stderr);
    assert.deepEqual(toolchainMissing(bumped.stdout), [], "the previously installed copy is still there");
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "opencode", "pi", "pool"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A listed binary with no installer would be reported missing forever. */
test("every binary the script promises has something that installs it", () => {
  for (const binary of AGENT_BINARIES) {
    assert.ok(
      new RegExp(`install_from ${binary}\\b`).test(AGENT_TOOLCHAIN_SCRIPT) ||
        new RegExp(`wanted ${binary}\\b`).test(AGENT_TOOLCHAIN_SCRIPT),
      `${binary} is in AGENT_BINARIES but nothing in the script installs it`,
    );
  }
});

/** Both routes down is still reported, not silently swallowed. */
test("opencode is reported missing when the release and the installer are both unreachable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-bothdown-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    sandbox.breaks("opencode", "opencode-release");
    const result = sandbox.run();

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), ["opencode"]);
    assert.match(result.stderr, /opencode release download failed/);
    assert.deepEqual(sandbox.published(), ["agy", "claude", "codex", "cursor-agent", "dsh", "fx", "muse", "pi", "pool"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs the real script under a temporary root, with curl, git and apt-get stubbed. */
class ToolchainSandbox {
  private script: string;
  private stubs: string;

  constructor(private root: string) {
    this.stubs = path.join(root, "stubs");
    this.script = this.relocate(AGENT_TOOLCHAIN_SCRIPT);

    mkdirSync(this.stubs, { recursive: true });
    // The real /tmp exists; the relocated one has to be made.
    mkdirSync(path.join(root, "tmp"), { recursive: true });
    this.stub("git", "exit 0");
    this.stub("apt-get", "exit 0");
    this.stub("sleep", "exit 0");
    this.stub("uname", "printf 'x86_64\\n'");
    // GNU tar runs xz to unpack Node, so a stub may only stand in where the host has none (macOS's tar decodes xz itself).
    if (spawnSync("sh", ["-c", "command -v xz"]).status !== 0) this.stub("xz", "exit 0");
    this.stub("sha256sum", `exec "${process.execPath}" -e '
const bytes = require("node:fs").readFileSync(process.argv[1]);
console.log(require("node:crypto").createHash("sha256").update(bytes).digest("hex"), process.argv[1]);
' -- "$1"`);

    // A real release tarball, so the tar and the move are exercised.
    const fixtures = path.join(root, "fixtures");
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(path.join(fixtures, "opencode"), "#!/bin/sh\nprintf '99.0.0\\n'\n");
    spawnSync("tar", ["-czf", path.join(fixtures, "opencode.tar.gz"), "-C", fixtures, "opencode"]);
    // Codex's package is a tree: bin/codex beside its helpers. The checksum
    // list is the real format, "<sha256> <asset>".
    const codexPackage = path.join(fixtures, "codex-package");
    mkdirSync(path.join(codexPackage, "bin"), { recursive: true });
    mkdirSync(path.join(codexPackage, "codex-path"), { recursive: true });
    writeFileSync(path.join(codexPackage, "bin/codex"), "#!/bin/sh\nprintf 'codex-cli 99.0.0\\n'\n");
    writeFileSync(path.join(codexPackage, "codex-path/rg"), "#!/bin/sh\nexit 0\n");
    spawnSync("tar", ["-czf", path.join(fixtures, "codex-package.tar.gz"), "-C", codexPackage, "."]);
    const digest = createHash("sha256").update(readFileSync(path.join(fixtures, "codex-package.tar.gz"))).digest("hex");
    writeFileSync(
      path.join(fixtures, "codex-package_SHA256SUMS"),
      ["x86_64", "aarch64"].map((arch) => `${digest}  codex-package-${arch}-unknown-linux-musl.tar.gz\n`).join(""),
    );
    this.breaks();

    // The shared private Node, already unpacked.
    const nodeBin = path.join(root, "opt/bento/node/bin");
    mkdirSync(nodeBin, { recursive: true });
    this.write(path.join(nodeBin, "node"), "#!/bin/sh\nprintf 'v22.22.2\\n'\n");
    this.write(
      path.join(nodeBin, "npm"),
      `#!/bin/sh
prefix=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --prefix ]; then prefix=$2; shift 2; continue; fi
  case "$1" in
    -*) shift; continue ;;
    @*) ;;
    *) shift; continue ;;
  esac
  package=$1
  shift
  case "$package" in
    @deepseek-ai/dsh@*) binary=dsh ;;
    @deepseek-ai/cordis-plugin-hmr@*) binary= ;;
    @earendil-works/pi-coding-agent) binary=pi ;;
    *) exit 1 ;;
  esac
  printf '%s\\n' "$package" >> ${root}/npm-installs
  [ -n "$binary" ] || continue
  mkdir -p "$prefix/bin"
  cat > "$prefix/bin/$binary" <<'EOF'
#!/bin/sh
case "$1" in
  --version|-V)
    if [ "$(basename "$0")" = dsh ]; then
      printf '%s\\n' '0.1.1-rc.2'
    else
      printf '%s\\n' '99.0.0'
    fi
    exit 0
    ;;
esac
printf '%s\\n' "\${DSH_MODEL:-}|\${DSH_PERMISSION_MODE:-}|\${DSH_TELEMETRY_DISABLED:-}|\$*" >> ${root}/dsh-runs
EOF
  chmod +x "$prefix/bin/$binary"
done
`,
    );

    const nodeFixture = path.join(fixtures, "node-v22.22.2-linux-x64");
    mkdirSync(path.join(nodeFixture, "bin"), { recursive: true });
    this.write(path.join(nodeFixture, "bin/node"), "#!/bin/sh\nprintf 'v22.22.2\\n'\n");
    this.write(path.join(nodeFixture, "bin/npm"), readFileSync(path.join(nodeBin, "npm"), "utf8"));
    spawnSync("tar", ["-cJf", path.join(fixtures, "node.tar.xz"), "-C", fixtures, path.basename(nodeFixture)]);
  }

  breaks(...broken: string[]): void {
    this.stub(
      "curl",
      `for arg in "$@"; do
  case "$arg" in
    -o) next=out ;;
    http*) url="$arg" ;;
    *) if [ "\${next:-}" = out ]; then out="$arg"; next=; fi ;;
  esac
done
echo "$url" >> ${this.root}/fetched
case "$url" in
  *nodejs.org/dist/*)
    cp ${this.root}/fixtures/node.tar.xz "$out"
    exit 0
    ;;
  # Codex's release package and the checksum list that vouches for it.
  # "codex-release" fails the download; "codex-checksum" serves a list
  # that does not match, which must be refused like a failed download.
  *openai/codex/releases/latest/download/codex-package_SHA256SUMS)
    for broken in ${broken.join(" ")}; do
      if [ "$broken" = codex-release ]; then exit 22; fi
      if [ "$broken" = codex-checksum ]; then
        printf '%064d  %s\\n' 0 codex-package-x86_64-unknown-linux-musl.tar.gz > "$out"
        printf '%064d  %s\\n' 0 codex-package-aarch64-unknown-linux-musl.tar.gz >> "$out"
        exit 0
      fi
    done
    cp ${this.root}/fixtures/codex-package_SHA256SUMS "$out"
    exit 0
    ;;
  *openai/codex/releases/latest/download/*)
    for broken in ${broken.join(" ")}; do
      if [ "$broken" = codex-release ]; then exit 22; fi
    done
    cp ${this.root}/fixtures/codex-package.tar.gz "$out"
    exit 0
    ;;
  # The release tarball the opencode fallback fetches, which is a real
  # gzipped tar carrying a file called opencode, not an installer.
  *releases/latest/download/*)
    for broken in ${broken.join(" ")}; do
      if [ "$broken" = opencode-release ]; then exit 22; fi
    done
    cp ${this.root}/fixtures/opencode.tar.gz "$out"
    exit 0
    ;;
  *opencode*) tool=opencode ;;
  *claude*) tool=claude ;;
  *codex*) tool=codex ;;
  *cursor*) tool=cursor-agent ;;
  *antigravity*) tool=agy ;;
  *poolside*) tool=pool ;;
  *dev.meta.ai*|*muse-launcher*) tool=muse ;;
  *fx.sh*) tool=fx ;;
  *) exit 22 ;;
esac
for broken in ${broken.join(" ")}; do
  if [ "$broken" = "$tool" ]; then echo "curl: (22) The requested URL returned error: 403" >&2; exit 22; fi
done
cat > "$out" <<EOF
#!/bin/sh
# pool's real installer refuses a headless run unless the EULA is
# accepted in the environment, so the stub refuses too: every
# assertion below that finds pool on the PATH is also an assertion
# that the acceptance reached the installer's own process.
if [ "$tool" = pool ] && ! env | grep -q POOL_INSTALL_ACCEPT_EULA=1; then
  echo "interactive confirmation required" >&2
  exit 1
fi
if [ "$tool" = muse ] && ! env | grep -q MUSE_NO_MODIFY_PATH=1; then
  echo "refusing to rewrite shell rc" >&2
  exit 1
fi
mkdir -p "$HOME/.local/bin"
if [ "$tool" = opencode ]; then
  echo '#!/bin/sh' > "$HOME/.local/bin/$tool"
  echo 'echo 99.0.0' >> "$HOME/.local/bin/$tool"
else
  : > "$HOME/.local/bin/$tool"
fi
chmod +x "$HOME/.local/bin/$tool"
EOF
`,
    );
  }

  run(
    script = this.script,
    env: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string } {
    rmSync(path.join(this.root, "fetched"), { force: true });
    const home = path.join(this.root, "home");
    mkdirSync(home, { recursive: true });
    const result = spawnSync("sh", ["-c", script], {
      env: { PATH: `${this.stubs}:${this.root}/usr/local/bin:/usr/bin:/bin`, HOME: home, ...env },
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  /** Uses the machine's own tool, for assertions about its real behaviour. */
  unstub(name: string): void {
    rmSync(path.join(this.stubs, name), { force: true });
  }

  /**
   * The sandbox after a TOOLCHAIN_VERSION bump: new stamp paths, and the
   * legacy marker moved so the old version's word is not inherited.
   */
  runAfterVersionBump(binaries?: readonly string[]): { status: number | null; stdout: string; stderr: string } {
    const bumped = agentToolchainScript(binaries)
      .replaceAll(TOOLCHAIN_STAMPS, `${TOOLCHAIN_STAMPS}-next`)
      .replaceAll(TOOLCHAIN_LEGACY_MARKER, `${TOOLCHAIN_LEGACY_MARKER}-next`);
    return this.run(this.relocate(bumped));
  }

  runFor(
    binaries: readonly string[],
    env: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string } {
    return this.run(this.relocate(agentToolchainScript(binaries)), env);
  }

  check(
    binaries: readonly string[],
    env: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string } {
    return this.run(this.relocate(toolchainCheckScript(binaries)), env);
  }

  published(): string[] {
    return readdirSync(path.join(this.root, "usr/local/bin")).sort();
  }

  fetched(): string[] {
    try {
      return readFileSync(path.join(this.root, "fetched"), "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Relocates every absolute path the script writes under the test's root.
   * Any path left absolute must be read-only.
   */
  private relocate(script: string): string {
    const moved = script.replaceAll(/(?<![\w/])\/(opt|usr\/local|root|tmp|etc)\//g, `${this.root}/$1/`);
    // /proc/cpuinfo is only read, to pick opencode's avx2 or baseline build.
    const allowed = new Set(["/dev/null", "/bin/sh", "/root", "/proc/cpuinfo"]);
    for (const line of moved.split("\n")) {
      if (line.trim().startsWith("#")) continue;
      for (const found of line.match(/(?<![\w.$/])\/[a-z][\w./-]*/g) ?? []) {
        if (found.startsWith(`${this.root}/`) || allowed.has(found)) continue;
        assert.fail(`the toolchain script writes outside the test's root: ${found}`);
      }
    }
    return moved;
  }

  private stub(name: string, body: string): void {
    this.write(path.join(this.stubs, name), `#!/bin/sh\n${body}\n`);
  }

  private write(file: string, body: string): void {
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }
}

function writeCliVersion(file: string, version: string): void {
  assert.ok(existsSync(file), `expected ${file} to exist before rewriting its version`);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
  chmodSync(file, 0o755);
}

test("the marker is versioned", () => {
  assert.match(TOOLCHAIN_STAMPS, /^\/opt\/bento\/toolchain\/v\d+$/);
  assert.match(TOOLCHAIN_LEGACY_MARKER, /^\/opt\/bento\/toolchain-v\d+$/);
  assert.ok(AGENT_TOOLCHAIN_SCRIPT.includes(`STAMPS=${TOOLCHAIN_STAMPS}`));
  assert.ok(AGENT_TOOLCHAIN_SCRIPT.includes(`LEGACY_MARKER=${TOOLCHAIN_LEGACY_MARKER}`));
  // Stamps sit beside the old marker: that path is a file on warm machines,
  // and a directory cannot replace it.
  assert.notEqual(TOOLCHAIN_STAMPS, TOOLCHAIN_LEGACY_MARKER);
  assert.ok(!TOOLCHAIN_STAMPS.startsWith(`${TOOLCHAIN_LEGACY_MARKER}/`));
});

/**
 * pool's installer needs the EULA accepted in its own environment. Asserted
 * on purpose: it is accepted on the operator's behalf.
 */
test("pool's install accepts the EULA, and only pool's", () => {
  const line = AGENT_TOOLCHAIN_SCRIPT.split("\n").find((candidate) => candidate.includes("install_from pool"));
  assert.ok(line, "nothing installs pool");
  assert.match(line, /POOL_INSTALL_ACCEPT_EULA=1 install_from pool/);
  // Scoped to that command, never exported.
  const mentions = AGENT_TOOLCHAIN_SCRIPT.split("\n").filter(
    (candidate) => candidate.includes("POOL_INSTALL_ACCEPT_EULA") && !candidate.trim().startsWith("#"),
  );
  assert.equal(mentions.length, 1);
});

/** The script's stderr goes to error tracking, so it carries only the failed installer's words. */
test("an installer that fails for good leaves its last lines on stderr, and one that works leaves none", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-output-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    sandbox.breaks("cursor-agent");
    const result = sandbox.runFor(["claude", "cursor-agent"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), ["cursor-agent"]);
    assert.match(result.stderr, /^bento: cursor install failed$/m);
    assert.match(result.stderr, /^bento: cursor: curl: \(22\) The requested URL returned error: 403$/m);
    assert.doesNotMatch(result.stderr, /bento: claude/);
    assert.deepEqual(readdirSync(path.join(root, "tmp")).filter((file) => file.endsWith(".log")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Codex installs from its release package: the installer's state under
 * ~/.codex broke reinstalls. So install, remove the command, install again.
 */
test("codex installs from its release package, checked against its checksum list", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-codex-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    writeFileSync(path.join(root, "stubs/uname"), "#!/bin/sh\nprintf 'x86_64\\n'\n", { mode: 0o755 });
    const first = sandbox.runFor(["codex"]);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(toolchainMissing(first.stdout), []);
    assert.ok(!sandbox.fetched().includes("https://chatgpt.com/codex/install.sh"), "the installer ran anyway");
    // The tree stays together: the binary finds rg beside it.
    assert.ok(existsSync(path.join(root, "opt/bento/codex/codex-path/rg")), "the package was not unpacked whole");
    const ran = spawnSync(path.join(root, "usr/local/bin/codex"), ["--version"], { encoding: "utf8" });
    assert.equal(ran.stdout.trim(), "codex-cli 99.0.0");

    // What the sprite test does before a reinstall: the command goes,
    // and so does the stamp.
    rmSync(path.join(root, "usr/local/bin/codex"));
    rmSync(path.join(root, TOOLCHAIN_STAMPS.replace(/^\//, ""), "codex"));
    const again = sandbox.runFor(["codex"]);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(toolchainMissing(again.stdout), [], "a reinstall left codex missing");
    assert.deepEqual(sandbox.fetched(), [
      "https://github.com/openai/codex/releases/latest/download/codex-package-x86_64-unknown-linux-musl.tar.gz",
      "https://github.com/openai/codex/releases/latest/download/codex-package_SHA256SUMS",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A package failing its checksum is not installed. Retried, then the installer. */
test("a codex package that fails its checksum is refused, and the installer is the fallback", () => {
  for (const broken of ["codex-checksum", "codex-release"]) {
    const root = mkdtempSync(path.join(tmpdir(), `bento-toolchain-${broken}-`));
    try {
      const sandbox = new ToolchainSandbox(root);
      writeFileSync(path.join(root, "stubs/uname"), "#!/bin/sh\nprintf 'x86_64\\n'\n", { mode: 0o755 });
      sandbox.breaks(broken);
      const result = sandbox.runFor(["codex"]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /codex release download failed/, broken);
      assert.ok(!existsSync(path.join(root, "opt/bento/codex")), `${broken}: a refused package was installed`);
      assert.equal(
        sandbox.fetched().filter((url) => url.endsWith("codex-package-x86_64-unknown-linux-musl.tar.gz")).length,
        3,
        `${broken}: the release was not retried`,
      );
      assert.ok(sandbox.fetched().includes("https://chatgpt.com/codex/install.sh"), `${broken}: no fallback`);
      assert.deepEqual(toolchainMissing(result.stdout), [], `${broken}: the fallback did not install codex`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

/** Only the card's own agents are installed, asserted by what was fetched. */
test("a card's own agents are the only ones installed", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-scoped-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    const result = sandbox.runFor(["claude", "codex"]);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.published(), ["claude", "codex"]);
    // Two installers only. The private Node is for pi and dsh alone.
    assert.deepEqual(sandbox.fetched().sort(), [
      "https://claude.ai/install.sh",
      "https://github.com/openai/codex/releases/latest/download/codex-package-x86_64-unknown-linux-musl.tar.gz",
      "https://github.com/openai/codex/releases/latest/download/codex-package_SHA256SUMS",
    ]);
    assert.equal(
      sandbox.fetched().filter((url) => url.includes("nodejs.org")).length,
      0,
      "a card with no npm-only agent downloaded the private Node",
    );

    const warm = sandbox.runFor(["claude", "codex"]);
    assert.equal(warm.status, 0, warm.stderr);
    assert.deepEqual(sandbox.fetched(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An agent added to the pipeline later is installed alone at the next provision. */
test("an agent added to the pipeline later is installed by the stage that needs it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-added-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.runFor(["claude", "codex"]).stdout), []);

    // An opencode stage is added: the next provision asks for three.
    const grown = sandbox.runFor(["claude", "codex", "opencode"]);
    assert.equal(grown.status, 0, grown.stderr);
    assert.deepEqual(toolchainMissing(grown.stdout), []);
    assert.deepEqual(sandbox.published(), ["claude", "codex", "opencode"]);
    // One fetch: the agent that was added.
    assert.equal(sandbox.fetched().length, 1);
    assert.match(sandbox.fetched()[0] ?? "", /releases\/latest\/download\/opencode-linux-/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Only a card with an npm-only agent pays for the private Node. */
test("the private Node is fetched only for the agents that are published on npm", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-node-scope-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    writeFileSync(path.join(root, "stubs/uname"), "#!/bin/sh\nprintf 'x86_64\\n'\n", { mode: 0o755 });
    // The harness leaves a Node unpacked. A cold machine has none.
    rmSync(path.join(root, "opt/bento/node"), { recursive: true, force: true });

    assert.deepEqual(toolchainMissing(sandbox.runFor(["claude"]).stdout), []);
    assert.equal(sandbox.fetched().filter((url) => url.includes("nodejs.org")).length, 0);

    assert.deepEqual(toolchainMissing(sandbox.runFor(["pi"]).stdout), []);
    assert.equal(sandbox.fetched().filter((url) => url.includes("nodejs.org")).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The missing line goes in the transcript, so it names only this card's agents. */
test("the missing line names only the agents this card asked for", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-scoped-missing-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    sandbox.breaks("claude");
    const result = sandbox.runFor(["claude", "codex"]);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), ["claude"]);
    assert.deepEqual(sandbox.published(), ["codex"]);

    // Only the failed CLI is retried: a failed install leaves no stamp.
    sandbox.breaks();
    const retry = sandbox.runFor(["claude", "codex"]);
    assert.deepEqual(toolchainMissing(retry.stdout), []);
    assert.deepEqual(sandbox.fetched(), ["https://claude.ai/install.sh"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Warm sprites hold the pre-stamp marker. Reading it as empty would reinstall
 * every CLI fleet wide at once.
 */
test("a machine holding the marker stamps replaced does not reinstall", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-legacy-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    // A warm sprite as this ships: every CLI, the old marker, no stamps.
    const stamps = path.join(root, TOOLCHAIN_STAMPS.replace(/^\//, ""));
    const legacy = path.join(root, TOOLCHAIN_LEGACY_MARKER.replace(/^\//, ""));
    rmSync(stamps, { recursive: true, force: true });
    writeFileSync(legacy, "");

    const after = sandbox.runFor(["claude", "codex"]);
    assert.equal(after.status, 0, after.stderr);
    assert.deepEqual(toolchainMissing(after.stdout), []);
    assert.deepEqual(sandbox.fetched(), [], "a warm machine reinstalled what it already had");

    /**
     * The marker must survive: a rollback or an older machine mid deploy
     * would otherwise reinstall everything.
     */
    // The pre-stamp script's whole test: `[ -f /opt/bento/toolchain-v<N> ]`.
    assert.equal(
      spawnSync("sh", ["-c", `[ -f ${legacy} ]`]).status,
      0,
      "the marker a rolled-back deploy reads was consumed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


/** Set on every provision, where `--add` would grow /etc/gitconfig each time. */
test("the git identity is written the same way however often it runs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-gitconfig-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    const gitconfig = path.join(root, "etc/gitconfig");
    mkdirSync(path.dirname(gitconfig), { recursive: true });
    /** The real git on a config this test owns: the flag used is what is under test. */
    sandbox.unstub("git");

    for (let provision = 0; provision < 3; provision += 1) {
      assert.equal(sandbox.runFor(["claude"], { GIT_CONFIG_SYSTEM: gitconfig }).status, 0);
    }
    const written = readFileSync(gitconfig, "utf8");
    assert.equal(
      written.split("\n").filter((line) => line.includes("directory")).length,
      1,
      `safe.directory was appended once per provision:\n${written}`,
    );
    assert.match(written, /no-reply@usebento\.ai/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A bump must reinstall each agent even when another card already installed a
 * different one at the new version.
 */
test("a bump reinstalls a card's agents one card at a time", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-scoped-bump-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.deepEqual(toolchainMissing(sandbox.run().stdout), []);

    const codexCard = sandbox.runAfterVersionBump(["codex"]);
    assert.equal(codexCard.status, 0, codexCard.stderr);
    assert.deepEqual(sandbox.fetched(), [
      "https://github.com/openai/codex/releases/latest/download/codex-package-x86_64-unknown-linux-musl.tar.gz",
      "https://github.com/openai/codex/releases/latest/download/codex-package_SHA256SUMS",
    ]);

    // The bump is still owed to claude on this machine.
    const claudeCard = sandbox.runAfterVersionBump(["claude"]);
    assert.equal(claudeCard.status, 0, claudeCard.stderr);
    assert.deepEqual(sandbox.fetched(), ["https://claude.ai/install.sh"]);

    // And neither card reinstalls the other's agent on a later stage.
    assert.deepEqual(sandbox.runAfterVersionBump(["codex"]).status, 0);
    assert.deepEqual(sandbox.fetched(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every agent CLI maps to a binary the toolchain installs", () => {
  for (const [cli, binary] of Object.entries(AGENT_CLI_BINARIES)) {
    if (binary === null) {
      // The in-process test agent spawns nothing, so it installs nothing.
      assert.equal(cli, "fake");
      continue;
    }
    assert.ok(
      (AGENT_BINARIES as readonly string[]).includes(binary),
      `${cli} maps to ${binary}, which the toolchain does not install`,
    );
  }
});

test("a pipeline's CLIs become the binaries to install, deduplicated and ordered", () => {
  assert.deepEqual(toolchainBinaries(["claude-code", "codex"]), ["claude", "codex"]);
  // Order follows AGENT_BINARIES, so one pipeline always renders one script.
  assert.deepEqual(toolchainBinaries(["codex", "claude-code"]), ["claude", "codex"]);
  assert.deepEqual(toolchainBinaries(["cursor", "cursor", "antigravity"]), ["agy", "cursor-agent"]);
  // The fake agent alone must not render an unparseable `for tool in ; do`.
  assert.deepEqual(toolchainBinaries(["fake"]), []);
  assert.equal(spawnSync("sh", ["-n", "-c", agentToolchainScript([])]).status, 0);
  assert.equal(spawnSync("sh", ["-n", "-c", toolchainCheckScript([])]).status, 0);
});

/** A card with no agent still gets git: provisioning clones straight afterwards. */
test("a card that asks for no agent still gets a usable sandbox", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-empty-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    const result = sandbox.runFor([]);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(toolchainMissing(result.stdout), []);
    assert.deepEqual(sandbox.fetched(), [], "a card with no agents went to the network");
    assert.deepEqual(sandbox.published(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The check is the top of the real script with no installer: it is the only
 * toolchain round trip on a warm machine.
 */
test("the check script carries no installer and is not mistaken for the install", () => {
  const check = toolchainCheckScript(["claude", "codex"]);
  const full = agentToolchainScript(["claude", "codex"]);
  assert.match(check, /ALL='claude codex'/);
  assert.doesNotMatch(check, /curl -fsSL|npm install|install_from/);
  assert.ok(check.length < full.length / 2, "the check is most of the script it was meant to avoid sending");
  assert.equal(spawnSync("sh", ["-n", "-c", check]).status, 0);
  // The sprite driver matches a running script by its first 80 characters, so
  // the two must open differently.
  assert.notEqual(check.slice(0, 80), full.slice(0, 80));
});

/** "ready" only when the full script has nothing to do. It changes nothing. */
test("the check names what a machine lacks, installs nothing, and says ready once it is there", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-check-"));
  try {
    const sandbox = new ToolchainSandbox(root);

    const cold = sandbox.check(["claude", "codex"]);
    assert.equal(cold.status, 0, cold.stderr);
    assert.deepEqual(toolchainCheck(cold.stdout), { ready: false, needed: ["claude", "codex"], git: true });
    assert.deepEqual(sandbox.fetched(), [], "the check went to the network");
    assert.deepEqual(sandbox.published(), []);

    assert.deepEqual(toolchainMissing(sandbox.runFor(["claude"]).stdout), []);
    const warm = sandbox.check(["claude"]);
    assert.equal(warm.status, 0, warm.stderr);
    assert.deepEqual(toolchainCheck(warm.stdout), { ready: true, needed: [], git: false });
    assert.deepEqual(sandbox.fetched(), []);

    // The machine never had codex, so the check names it alone.
    assert.deepEqual(toolchainCheck(sandbox.check(["codex"]).stdout).needed, ["codex"]);
    assert.deepEqual(toolchainCheck(sandbox.check(["claude", "codex"]).stdout).needed, ["codex"]);

    // A CLI that went missing after it was stamped is work again.
    rmSync(path.join(root, "usr/local/bin/claude"));
    rmSync(path.join(root, "home/.local/bin/claude"));
    assert.deepEqual(toolchainCheck(sandbox.check(["claude"]).stdout), { ready: false, needed: ["claude"], git: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A warm sprite from before stamps is ready too, and so is a card with no agent to install. */
test("the check reads the pre-stamp marker, and a card with no agent is ready", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-check-legacy-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.equal(toolchainCheck(sandbox.check([]).stdout).ready, true);

    assert.deepEqual(toolchainMissing(sandbox.runFor(["claude"]).stdout), []);
    rmSync(path.join(root, TOOLCHAIN_STAMPS.replace(/^\//, "")), { recursive: true });
    assert.deepEqual(toolchainCheck(sandbox.check(["claude"]).stdout).needed, ["claude"]);
    writeFileSync(path.join(root, TOOLCHAIN_LEGACY_MARKER.replace(/^\//, "")), "");
    assert.equal(toolchainCheck(sandbox.check(["claude"]).stdout).ready, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * With a base package missing the install runs a package manager, so no side
 * by side checkout is offered.
 */
test("the check does not offer a side by side checkout when a base package is missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bento-toolchain-check-packages-"));
  try {
    const sandbox = new ToolchainSandbox(root);
    assert.equal(toolchainCheck(sandbox.check(["claude"]).stdout).git, true, "every base package is here");

    // The same machine with unzip gone: git still resolves.
    const bin = path.join(root, "bin-without-unzip");
    mkdirSync(bin);
    for (const dir of ["/usr/bin", "/bin"]) {
      for (const name of readdirSync(dir)) {
        if (name === "unzip") continue;
        // /bin is often /usr/bin, and a dangling link reads as absent. The
        // first link of a name wins.
        try {
          symlinkSync(path.join(dir, name), path.join(bin, name));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
    }
    const without = sandbox.check(["claude"], { PATH: `${root}/stubs:${root}/usr/local/bin:${bin}` });
    assert.equal(without.status, 0, without.stderr);
    assert.deepEqual(toolchainCheck(without.stdout), { ready: false, needed: ["claude"], git: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output that says nothing is work to do, never ready", () => {
  assert.deepEqual(toolchainCheck(""), { ready: false, needed: [], git: false });
});
