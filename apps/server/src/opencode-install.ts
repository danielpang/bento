import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Where a local server keeps the CLIs it installed itself. */
export function bentoToolsBin(dataDir: string): string {
  return join(dataDir, "tools", "bin");
}

/**
 * Puts Bento's own tools folder on this process's PATH, which the local
 * process driver spawns with and checks, so a CLI Bento installed is found
 * like one the person installed. Last, so theirs wins.
 */
export function addBentoToolsToPath(dataDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const bin = bentoToolsBin(dataDir);
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!dirs.includes(bin)) env.PATH = [...dirs, bin].join(delimiter);
}

/** The release asset opencode publishes for this machine, as its installer picks it. */
export function opencodeAsset(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (!cpu) return null;
  if (platform === "darwin") return `opencode-darwin-${cpu}.zip`;
  if (platform === "linux") return `opencode-linux-${cpu}.tar.gz`;
  return null;
}

/** Pinned to a release a real Zen run was checked against; latest can change flags under the adapter. */
export const OPENCODE_VERSION = "v2.6.6";
const RELEASE = `https://github.com/anomalyco/opencode/releases/download/${OPENCODE_VERSION}`;

let inFlight: Promise<string> | null = null;

/**
 * Downloads the pinned opencode release into Bento's tools folder and answers
 * its path. One download at a time; a second caller waits on the first.
 */
export function installOpencode(dataDir: string, fetcher: typeof fetch = fetch): Promise<string> {
  inFlight ??= download(dataDir, fetcher).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function download(dataDir: string, fetcher: typeof fetch): Promise<string> {
  const asset = opencodeAsset();
  if (!asset) throw new Error(`opencode has no release for ${process.platform} ${process.arch}.`);
  const response = await fetcher(`${RELEASE}/${asset}`, { redirect: "follow" });
  if (!response.ok) throw new Error(`Downloading opencode failed with HTTP ${response.status}.`);
  // Beside the target, so the rename below stays on one volume.
  await mkdir(join(dataDir, "tools"), { recursive: true });
  const work = await mkdtemp(join(dataDir, "tools", ".opencode-"));
  try {
    const archive = join(work, asset);
    await writeFile(archive, Buffer.from(await response.arrayBuffer()));
    if (asset.endsWith(".zip")) await run("unzip", ["-q", "-o", archive, "-d", work]);
    else await run("tar", ["-xzf", archive, "-C", work]);
    const bin = bentoToolsBin(dataDir);
    await mkdir(bin, { recursive: true });
    const target = join(bin, "opencode");
    // Renamed into place, so a run never spawns a half written binary.
    await chmod(join(work, "opencode"), 0o755);
    await rename(join(work, "opencode"), target);
    return target;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
