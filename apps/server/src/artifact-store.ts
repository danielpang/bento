import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AwsClient } from "aws4fetch";
import type { Env } from "./env.js";

/**
 * Where binary artifact bytes live, never the authority: access is decided by
 * the run_artifacts row in Postgres. Keys are server-generated and
 * org-prefixed, never derived from agent output. Multi mode uses an
 * S3-compatible bucket, local mode the data directory.
 */
export interface ArtifactStore {
  description: string;
  put(key: string, data: Buffer, mime: string): Promise<void>;
  /** Null when the object is gone, which callers report rather than hide. */
  get(key: string): Promise<Buffer | null>;
  /**
   * Writes `body` without holding it in memory where the store allows, and
   * answers its size. Past `maxBytes` it throws ArtifactTooLarge and keeps
   * nothing.
   */
  putStream(key: string, body: Readable, mime: string, maxBytes: number | null): Promise<number>;
  getStream(key: string): Promise<Readable | null>;
  remove(keys: string[]): Promise<void>;
}

export class ArtifactTooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`the body is larger than ${maxBytes} bytes`);
    this.name = "ArtifactTooLarge";
  }
}

function counter(maxBytes: number | null): Transform & { bytes: number } {
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      transform.bytes += chunk.byteLength;
      if (maxBytes !== null && transform.bytes > maxBytes) done(new ArtifactTooLarge(maxBytes));
      else done(null, chunk);
    },
  }) as Transform & { bytes: number };
  transform.bytes = 0;
  return transform;
}

/**
 * Keys are minted by the server, so a bad one is a bug. Checked anyway: this
 * is the only line between a key and the filesystem in the disk store.
 */
function assertSafeKey(key: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(key) || key.split("/").includes("..")) {
    throw new Error(`unsafe artifact key: ${key}`);
  }
}

export class DiskArtifactStore implements ArtifactStore {
  readonly description: string;
  private root: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "artifacts");
    this.description = this.root;
  }

  async put(key: string, data: Buffer): Promise<void> {
    assertSafeKey(key);
    const file = path.join(this.root, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }

  async putStream(key: string, body: Readable, _mime: string, maxBytes: number | null): Promise<number> {
    assertSafeKey(key);
    const file = path.join(this.root, key);
    await mkdir(path.dirname(file), { recursive: true });
    // A reader never sees a partial file under the key.
    const partial = `${file}.partial-${crypto.randomUUID()}`;
    const count = counter(maxBytes);
    try {
      await pipeline(body, count, createWriteStream(partial, { flags: "wx" }));
      await rename(partial, file);
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    }
    return count.bytes;
  }

  async get(key: string): Promise<Buffer | null> {
    assertSafeKey(key);
    try {
      return await readFile(path.join(this.root, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async getStream(key: string): Promise<Readable | null> {
    assertSafeKey(key);
    const stream = createReadStream(path.join(this.root, key));
    try {
      await new Promise<void>((resolve, reject) => {
        stream.once("open", () => resolve());
        stream.once("error", reject);
      });
    } catch (err) {
      stream.destroy();
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    return stream;
  }

  async remove(keys: string[]): Promise<void> {
    for (const key of keys) {
      assertSafeKey(key);
      await rm(path.join(this.root, key), { force: true });
    }
  }
}

export interface S3StoreOptions {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** Any S3-compatible bucket (Tigris, R2, S3) over signed HTTP via aws4fetch. */
export class S3ArtifactStore implements ArtifactStore {
  readonly description: string;
  private client: AwsClient;
  private base: string;

  constructor(options: S3StoreOptions) {
    this.client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      region: options.region,
      service: "s3",
    });
    this.base = `${options.endpoint.replace(/\/$/, "")}/${options.bucket}`;
    this.description = this.base;
  }

  private url(key: string): string {
    assertSafeKey(key);
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async put(key: string, data: Buffer, mime: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), {
      method: "PUT",
      headers: { "content-type": mime, "content-length": String(data.byteLength) },
      body: new Uint8Array(data),
    });
    if (!res.ok) throw new Error(`artifact store PUT ${key} answered ${res.status}: ${await res.text()}`);
  }

  /** Buffered: a signed PUT needs its length up front. */
  async putStream(key: string, body: Readable, mime: string, maxBytes: number | null): Promise<number> {
    const chunks: Buffer[] = [];
    await pipeline(body, counter(maxBytes), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) chunks.push(chunk);
    });
    const data = Buffer.concat(chunks);
    await this.put(key, data, mime);
    return data.byteLength;
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await this.client.fetch(this.url(key), { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`artifact store GET ${key} answered ${res.status}: ${await res.text()}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async getStream(key: string): Promise<Readable | null> {
    const res = await this.client.fetch(this.url(key), { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`artifact store GET ${key} answered ${res.status}: ${await res.text()}`);
    if (!res.body) return Readable.from([]);
    return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  }

  async remove(keys: string[]): Promise<void> {
    for (const key of keys) {
      const res = await this.client.fetch(this.url(key), { method: "DELETE" });
      // 404 means already gone, which is what remove wanted.
      if (!res.ok && res.status !== 404) {
        throw new Error(`artifact store DELETE ${key} answered ${res.status}`);
      }
    }
  }
}

/**
 * Boot-time choice of store. A fully configured S3 bucket wins:
 * BENTO_ARTIFACTS_* first, then the AWS_* / BUCKET_NAME names `fly storage
 * create` injects. Local mode falls back to the data directory. Multi mode
 * without a bucket gets null, because the deploy's disk is ephemeral.
 */
export function createArtifactStore(env: Env): ArtifactStore | null {
  const bucket = env.BENTO_ARTIFACTS_BUCKET ?? env.BUCKET_NAME;
  const endpoint = env.BENTO_ARTIFACTS_ENDPOINT ?? env.AWS_ENDPOINT_URL_S3;
  const accessKeyId = env.BENTO_ARTIFACTS_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.BENTO_ARTIFACTS_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
  if (bucket && endpoint && accessKeyId && secretAccessKey) {
    return new S3ArtifactStore({
      bucket,
      endpoint,
      accessKeyId,
      secretAccessKey,
      region: env.BENTO_ARTIFACTS_REGION ?? env.AWS_REGION ?? "auto",
    });
  }
  if (env.BENTO_MODE !== "multi") return new DiskArtifactStore(env.BENTO_DATA_DIR);
  return null;
}
