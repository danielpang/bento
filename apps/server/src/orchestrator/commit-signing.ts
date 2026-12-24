import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export const COMMIT_SIGN_URL_ENV = "BENTO_COMMIT_SIGN_URL";
/** Not named TOKEN or KEY, which Codex drops from its shell. */
export const COMMIT_SIGN_AUTH_ENV = "BENTO_COMMIT_SIGN_AUTH";
export const COMMIT_PAYLOAD_MAX = 1024 * 1024;
const SIGN_TIMEOUT_MS = 10_000;

async function globalConfig(key: string, type: "bool" | "path"): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["config", "--global", `--type=${type}`, "--get", key]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The private key file the person signs commits with, when their own git
 * signs every commit with an SSH key kept in a file. A key that lives only in
 * an agent, and OpenPGP, are not signed for.
 */
export async function personSigningKey(): Promise<string | null> {
  if ((await globalConfig("commit.gpgsign", "bool")) !== "true") return null;
  try {
    const { stdout } = await run("git", ["config", "--global", "--get", "gpg.format"]);
    if (stdout.trim() !== "ssh") return null;
  } catch {
    return null;
  }
  const named = await globalConfig("user.signingkey", "path");
  if (!named || !named.startsWith("/")) return null;
  const key = named.replace(/\.pub$/, "");
  return (await stat(key).then((entry) => entry.isFile(), () => false)) ? key : null;
}

/** What git signs: a commit or a tag, never arbitrary bytes. */
export function isGitObject(payload: Buffer): boolean {
  return /^(tree|object) [0-9a-f]{40,64}\n/.test(payload.subarray(0, 80).toString("latin1"));
}

/**
 * Signs in the `git` namespace, so the signature proves nothing to an SSH
 * server. A key with a passphrase fails here: there is nobody to ask.
 */
export function signGitObject(key: string, payload: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh-keygen", ["-Y", "sign", "-n", "git", "-f", key], {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: SIGN_TIMEOUT_MS,
      env: { ...process.env, SSH_ASKPASS_REQUIRE: "never" },
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const signature = Buffer.concat(out).toString("utf8");
      if (code === 0 && signature.startsWith("-----BEGIN SSH SIGNATURE-----")) resolve(signature);
      else reject(new Error(`ssh-keygen could not sign (exit ${code})`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(payload);
  });
}
