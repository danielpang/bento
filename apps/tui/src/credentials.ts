import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { TokenStore } from "@bento/api-client";

const CONFIG_DIR = path.join(homedir(), ".bento");
const CREDENTIALS_FILE = path.join(CONFIG_DIR, "credentials.json");

interface Credentials {
  /** The last login, as every earlier version wrote it. */
  baseUrl?: string;
  token?: string;
  /** Every saved login by server URL, so a remote machine's token does not replace a hosted login. */
  servers?: Record<string, string>;
}

async function readCredentials(): Promise<Credentials> {
  try {
    const parsed = JSON.parse(await readFile(CREDENTIALS_FILE, "utf8")) as Credentials;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Stores the device flow's token. A live session token: written 0600, never logged. */
export class FileTokenStore implements TokenStore {
  private cached: string | null | undefined;

  constructor(private baseUrl: string) {}

  async get(): Promise<string | null> {
    if (this.cached !== undefined) return this.cached;
    const creds = await readCredentials();
    this.cached = creds.servers?.[this.baseUrl] ?? (creds.baseUrl === this.baseUrl ? (creds.token ?? null) : null);
    return this.cached;
  }

  async set(token: string | null): Promise<void> {
    this.cached = token;
    const creds = await readCredentials();
    const servers = { ...creds.servers };
    let payload: Credentials;
    if (token === null) {
      delete servers[this.baseUrl];
      payload = creds.baseUrl === this.baseUrl ? { servers } : { ...creds, servers };
    } else {
      servers[this.baseUrl] = token;
      payload = { baseUrl: this.baseUrl, token, servers };
    }
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(CREDENTIALS_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await chmod(CREDENTIALS_FILE, 0o600);
  }
}

export const credentialsPath = CREDENTIALS_FILE;
