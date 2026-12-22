import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { ArtifactTooLarge, DiskArtifactStore, createArtifactStore } from "./artifact-store.js";
import { loadEnv } from "./env.js";

test("the disk store round-trips bytes and forgets removed keys", async () => {
  const store = new DiskArtifactStore(await mkdtemp(path.join(tmpdir(), "bento-artifacts-")));
  const key = "org/org-a/feature/f1/run/r1/a1";
  const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);

  await store.put(key, body, "image/png");
  assert.deepEqual(await store.get(key), body);

  await store.remove([key]);
  assert.equal(await store.get(key), null, "a removed key reads as absent");
  await store.remove([key]); // removing again is not an error
});

test("the disk store streams a body in and out, and keeps nothing of one past its limit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bento-artifacts-"));
  const store = new DiskArtifactStore(dir);
  const chunks = Array.from({ length: 8 }, (_, i) => Buffer.alloc(64 * 1024, i));
  const key = "org/local/project/p1/file/f1";
  assert.equal(await store.putStream(key, Readable.from(chunks), "application/octet-stream", null), 8 * 64 * 1024);
  const read: Buffer[] = [];
  for await (const chunk of (await store.getStream(key))!) read.push(chunk as Buffer);
  assert.deepEqual(Buffer.concat(read), Buffer.concat(chunks));
  assert.equal(await store.getStream("org/local/project/p1/file/missing"), null);

  const capped = "org/local/project/p1/file/f2";
  await assert.rejects(store.putStream(capped, Readable.from(chunks), "application/octet-stream", 100 * 1024), ArtifactTooLarge);
  assert.equal(await store.get(capped), null);
  assert.deepEqual(await readdir(path.join(dir, "artifacts", "org/local/project/p1/file")), ["f1"], "no partial file is left behind");
});

test("keys that could leave the store's directory are refused", async () => {
  const store = new DiskArtifactStore(await mkdtemp(path.join(tmpdir(), "bento-artifacts-")));
  for (const key of ["../outside", "org/../../etc/passwd", "/absolute", ""]) {
    await assert.rejects(store.get(key), /unsafe artifact key/, `key ${JSON.stringify(key)} must be refused`);
  }
});

test("boot picks the store the environment describes", () => {
  const base = { DATABASE_URL: "postgres://x/y", BENTO_DATA_DIR: "/tmp/bento-store-test" };

  const local = createArtifactStore(loadEnv({ ...base, BENTO_MODE: "local" } as NodeJS.ProcessEnv));
  assert.ok(local instanceof DiskArtifactStore);

  const bare = createArtifactStore(loadEnv({ ...base, BENTO_MODE: "multi" } as NodeJS.ProcessEnv));
  assert.equal(bare, null);

  // The names `fly storage create` injects are enough on their own.
  const tigris = createArtifactStore(
    loadEnv({
      ...base,
      BENTO_MODE: "multi",
      BUCKET_NAME: "bento-artifacts",
      AWS_ENDPOINT_URL_S3: "https://fly.storage.tigris.dev",
      AWS_ACCESS_KEY_ID: "tid_x",
      AWS_SECRET_ACCESS_KEY: "tsec_y",
      AWS_REGION: "auto",
    } as NodeJS.ProcessEnv),
  );
  assert.ok(tigris);
  assert.match(tigris.description, /fly\.storage\.tigris\.dev\/bento-artifacts/);

  // BENTO_ARTIFACTS_* wins over the generic names when both are set.
  const named = createArtifactStore(
    loadEnv({
      ...base,
      BENTO_MODE: "multi",
      BENTO_ARTIFACTS_BUCKET: "explicit",
      BENTO_ARTIFACTS_ENDPOINT: "https://example.test",
      BENTO_ARTIFACTS_ACCESS_KEY_ID: "a",
      BENTO_ARTIFACTS_SECRET_ACCESS_KEY: "b",
      BUCKET_NAME: "generic",
      AWS_ENDPOINT_URL_S3: "https://other.test",
      AWS_ACCESS_KEY_ID: "c",
      AWS_SECRET_ACCESS_KEY: "d",
    } as NodeJS.ProcessEnv),
  );
  assert.match(named!.description, /example\.test\/explicit/);
});
