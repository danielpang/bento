/**
 * A product event. Nothing in this server builds a sink for these today; the
 * seam is kept for an embedding caller and for tests. Callers pass the user and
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

export function captureQuietly(analytics: Analytics | null | undefined, event: ServerEvent): void {
  if (!analytics) return;
  try {
    analytics.capture(event);
  } catch (err) {
    console.warn("could not capture analytics:", err);
  }
}
