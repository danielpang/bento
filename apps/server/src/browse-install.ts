import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { bentoToolsBin } from "./opencode-install.js";

const run = promisify(execFile);

/** Pinned to the release Bento's agents were checked against. Browse updates itself from there. */
export const BROWSE_VERSION = "0.5.1";
const REGISTRY = "https://registry.npmjs.org";

/** The npm package holding Browse's binary for this machine. */
export function browsePackage(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  if (platform !== "darwin" && platform !== "linux") return null;
  return arch === "arm64" || arch === "x64" ? `@opencode/browse-${platform}-${arch}` : null;
}

let inFlight: Promise<string> | null = null;

/** Puts Browse in Bento's tools folder and answers its path. A second caller waits on the first. */
export function installBrowse(dataDir: string, fetcher: typeof fetch = fetch): Promise<string> {
  inFlight ??= download(dataDir, fetcher).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function fetched(fetcher: typeof fetch, url: string): Promise<Response> {
  const response = await fetcher(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`Downloading Browse failed with HTTP ${response.status}.`);
  return response;
}

async function download(dataDir: string, fetcher: typeof fetch): Promise<string> {
  const name = browsePackage();
  if (!name) throw new Error(`Browse has no release for ${process.platform} ${process.arch}.`);
  const manifest = (await (await fetched(fetcher, `${REGISTRY}/${name}/${BROWSE_VERSION}`)).json()) as {
    dist: { tarball: string; integrity: string };
  };
  const bytes = Buffer.from(await (await fetched(fetcher, manifest.dist.tarball)).arrayBuffer());
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== manifest.dist.integrity) {
    throw new Error("The Browse download did not match its checksum, so it was not installed.");
  }
  // Beside the target, so the rename below stays on one volume.
  await mkdir(join(dataDir, "tools"), { recursive: true });
  const work = await mkdtemp(join(dataDir, "tools", ".browse-"));
  try {
    const archive = join(work, "browse.tgz");
    await writeFile(archive, bytes);
    await run("tar", ["-xzf", archive, "-C", work]);
    const binary = join(work, "package", "bin", "browse");
    const bin = bentoToolsBin(dataDir);
    await mkdir(bin, { recursive: true });
    await chmod(binary, 0o755);
    await rename(binary, join(bin, "browse"));
    return join(bin, "browse");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
