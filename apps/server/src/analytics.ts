import { PostHog } from "posthog-node";
import { posthogApiKey, type Env } from "./env.js";

/**
 * A product event on its way to PostHog. Callers pass the user and
 * organization when known, and the fallback chain picks the distinct id.
 */
export interface ServerEvent {
  event: string;
  userId?: string | null;
  /** The tenant the event happened in; becomes a PostHog group. */
  organizationId?: string | null;
  properties?: Record<string, unknown>;
}

export interface Analytics {
  capture(event: ServerEvent): void;
  captureException(
    error: unknown,
    userId?: string | null,
    organizationId?: string | null,
    properties?: Record<string, unknown>,
  ): void;
  /** Undefined when PostHog could not say. */
  isFeatureEnabled?(
    flag: string,
    userId: string,
    personProperties: Record<string, string>,
  ): Promise<boolean | undefined>;
  /** Flushes the queue and removes process listeners; call on shutdown. */
  shutdown(): Promise<void>;
}

/**
 * Shutdown flush budget. Kept well under the process's ten second shutdown
 * deadline (index.ts), so a PostHog outage cannot turn a graceful stop into a
 * hard kill.
 */
const FLUSH_BUDGET_MS = 2000;

/**
 * Wraps a pg-boss handler so a throw reaches error tracking before pg-boss
 * absorbs it into a retry.
 */
export function captureJobErrors<Args extends unknown[]>(
  analytics: Analytics | undefined,
  queue: string,
  handler: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args: Args) => {
    try {
      await handler(...args);
    } catch (err) {
      analytics?.captureException(err, null, null, { queue });
      throw err;
    }
  };
}

/**
 * Builds the PostHog client, or null when this process must not send. Local
 * mode is always null, even with a leftover key. server.ts announces that
 * analytics is off.
 */
export function createAnalytics(env: Env): Analytics | null {
  const apiKey = posthogApiKey(env);
  if (!apiKey) return null;

  /**
   * Exception autocapture registers process listeners the SDK never removes.
   * Snapshot them so shutdown can remove them: tests and the embedded TUI
   * start and stop servers in one process.
   */
  const beforeException = new Set(process.listeners("uncaughtException"));
  const beforeRejection = new Set(process.listeners("unhandledRejection"));

  const client = new PostHog(apiKey, {
    host: env.POSTHOG_HOST,
    enableExceptionAutocapture: true,
  });

  const addedException = process.listeners("uncaughtException").filter((l) => !beforeException.has(l));
  const addedRejection = process.listeners("unhandledRejection").filter((l) => !beforeRejection.has(l));

  // The SDK never throws into the caller; failures surface here.
  client.on("error", (err) => {
    console.warn("posthog client error:", err);
  });

  const mode = env.BENTO_MODE;
  const environment = env.BENTO_ENVIRONMENT;

  /**
   * Super properties also cover the SDK's own autocaptured exceptions, which
   * never pass through the wrappers below.
   */
  void client.register({ environment, bento_mode: mode });

  return {
    capture({ event, userId, organizationId, properties }: ServerEvent): void {
      /**
       * A synthetic distinct id (the organization, or the server) counts the
       * event but must not mint a person profile.
       */
      const distinctId = userId ?? (organizationId ? `organization:${organizationId}` : "bento-server");
      client.capture({
        distinctId,
        event,
        properties: {
          environment,
          bento_mode: mode,
          ...(userId ? {} : { $process_person_profile: false }),
          ...properties,
        },
        ...(organizationId ? { groups: { organization: organizationId } } : {}),
      });
    },

    captureException(
      error: unknown,
      userId?: string | null,
      organizationId?: string | null,
      properties?: Record<string, unknown>,
    ): void {
      const distinctId = userId ?? (organizationId ? `organization:${organizationId}` : "bento-server");
      client.captureException(error instanceof Error ? error : new Error(String(error)), distinctId, {
        environment,
        bento_mode: mode,
        ...(userId ? {} : { $process_person_profile: false }),
        // Event-level group, so error tracking can say which tenant is hit.
        ...(organizationId ? { $groups: { organization: organizationId } } : {}),
        ...properties,
      });
    },

    async isFeatureEnabled(flag, userId, personProperties) {
      return client.isFeatureEnabled(flag, userId, { personProperties, sendFeatureFlagEvents: false });
    },

    async shutdown(): Promise<void> {
      for (const listener of addedException) process.removeListener("uncaughtException", listener);
      for (const listener of addedRejection) process.removeListener("unhandledRejection", listener);
      await client.shutdown(FLUSH_BUDGET_MS);
    },
  };
}

/**
 * Capture must never change a request's outcome. The SDK queues and reports
 * its own errors; a fake or a future wrapper might still throw.
 */
export function captureQuietly(analytics: Analytics | null | undefined, event: ServerEvent): void {
  if (!analytics) return;
  try {
    analytics.capture(event);
  } catch (err) {
    console.warn("could not capture analytics:", err);
  }
}
