import { randomUUID } from "node:crypto";

/** What the desktop app is asked to do in a conversation's tab of its browser panel. */
export type BrowserCommand =
  | { action: "open"; url: string }
  /** Runs in a script world of its own, which the page cannot see into. Answers with the script's string. */
  | { action: "evaluate"; script: string }
  | { action: "screenshot" }
  | { action: "back" }
  | { action: "state" };

export type BrowserAnswer =
  | { ok: true; url: string; title: string; loading: boolean; value?: string | undefined; /** A JPEG, base64. */ image?: string | undefined }
  | { ok: false; error: string };

export interface BrowserRequest {
  id: string;
  featureId: string;
  command: BrowserCommand;
}

export const NO_BROWSER_HOST = "Bento's browser is not open on this computer. Ask the person to open the Bento app.";
const ANSWER_WITHIN_MS = 45_000;

/**
 * The desktop app, as the browser agents use. The app holds one stream open
 * and answers each request by its id; the newest app still connected is the one asked.
 */
export class BrowserHost {
  private apps: ((request: BrowserRequest) => void)[] = [];
  private waiting = new Map<string, { owner: unknown; answer: (answer: BrowserAnswer) => void }>();

  get connected(): boolean {
    return this.apps.length > 0;
  }

  /** Returns what to call when the app's stream ends. */
  connect(send: (request: BrowserRequest) => void): () => void {
    this.apps.push(send);
    return () => {
      this.apps = this.apps.filter((app) => app !== send);
      for (const [id, wait] of this.waiting) {
        if (wait.owner === send) this.settle(id, { ok: false, error: NO_BROWSER_HOST });
      }
    };
  }

  ask(featureId: string, command: BrowserCommand, withinMs = ANSWER_WITHIN_MS): Promise<BrowserAnswer> {
    const send = this.apps.at(-1);
    if (!send) return Promise.resolve({ ok: false, error: NO_BROWSER_HOST });
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(id, { ok: false, error: "The page did not answer in time." }), withinMs);
      this.waiting.set(id, {
        owner: send,
        answer: (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
      });
      send({ id, featureId, command });
    });
  }

  /** False when nobody waits for that id any more. */
  settle(id: string, answer: BrowserAnswer): boolean {
    const wait = this.waiting.get(id);
    if (!wait) return false;
    this.waiting.delete(id);
    wait.answer(answer);
    return true;
  }
}
