import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browsePackage, installBrowse } from "./browse-install.js";

test("names the package for this machine", () => {
  assert.equal(browsePackage("darwin", "arm64"), "@opencode/browse-darwin-arm64");
  assert.equal(browsePackage("win32", "x64"), null);
});

test("refuses a download that does not match its checksum", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bento-browse-"));
  const fetcher = (async (url: string) =>
    String(url).endsWith(".tgz")
      ? new Response("tampered")
      : Response.json({ dist: { tarball: "https://example.test/b.tgz", integrity: "sha512-nope" } })) as typeof fetch;
  await assert.rejects(installBrowse(dir, fetcher), /checksum/);
});
