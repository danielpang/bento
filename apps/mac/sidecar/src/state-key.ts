import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const STATE_KEY_FILE = "state-signing-key";
const MIN_LENGTH = 32;

/**
 * The key the server signs OAuth state with, passed as BETTER_AUTH_SECRET,
 * which unlike BENTO_SECRET_KEY does not change the key stored credentials
 * are encrypted with. Made once per data folder, readable only by its owner.
 */
export async function ensureStateKey(dataDir: string): Promise<string> {
  const file = path.join(dataDir, STATE_KEY_FILE);
  const existing = (await fs.readFile(file, "utf8").catch(() => "")).trim();
  if (existing.length >= MIN_LENGTH) {
    await fs.chmod(file, 0o600);
    return existing;
  }
  const key = randomBytes(32).toString("hex");
  await fs.writeFile(file, key, { mode: 0o600 });
  await fs.chmod(file, 0o600);
  return key;
}
