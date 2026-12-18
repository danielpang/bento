import assert from "node:assert/strict";
import test from "node:test";
import { connectionLines, serveCommand, systemdUnit } from "./remote.js";

test("the service runs this CLI's serve --remote with the chosen port and data", () => {
  const command = serveCommand({ port: 4410, dataDir: "/home/me/.bento", sandbox: "docker" });
  assert.equal(command[0], process.execPath);
  assert.deepEqual(command.slice(-8), ["serve", "--remote", "--port", "4410", "--data-dir", "/home/me/.bento", "--sandbox", "docker"]);
  assert.deepEqual(
    serveCommand({ port: 1, dataDir: "/d", sandbox: "local-process", db: "postgres://x/app" }).slice(-2),
    ["--db", "postgres://x/app"],
  );
});

test("the unit restarts on failure, keeps the PATH, and quotes what needs it", () => {
  const unit = systemdUnit(["/usr/bin/node", "/opt/bento cli/cli.js", "serve", "--remote"], { PATH: "/usr/bin:/home/me/.local/bin" });
  assert.match(unit, /^ExecStart=\/usr\/bin\/node "\/opt\/bento cli\/cli\.js" serve --remote$/m);
  assert.match(unit, /^Environment=PATH=\/usr\/bin:\/home\/me\/\.local\/bin$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("the connection lines name the SSH login, the port, and a connection string", () => {
  const lines = connectionLines("bnt_abc", 4400, "192.168.1.9");
  assert.match(lines[0]!, /bnt_abc/);
  assert.match(lines[1]!, /@.* remote port 4400/);
  assert.match(lines[2]!, /bento:\/\/192\.168\.1\.9:4400#bnt_abc/);
  assert.equal(connectionLines("bnt_abc", 4400).length, 2, "on loopback only SSH reaches it");
});

test("the service leaves the sandbox open when nobody chose one", () => {
  const command = serveCommand({ port: 4400, dataDir: "/d", sandbox: "docker", sandboxChosen: false });
  assert.equal(command.includes("--sandbox"), false);
});
