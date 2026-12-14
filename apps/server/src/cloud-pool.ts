import { createPool } from "@bento/db";

/**
 * A plan check is one indexed read, so four covers a burst. Kept far under
 * the app pool (16 on the web process).
 */
export const CLOUD_POOL_MAX = 4;

/**
 * The pool handed to `BENTO_CLOUD_MODULE`. Entitlement checks run inside the
 * request's tenant transaction, which already holds an app-pool client, and a
 * second checkout from that pool deadlocks under a burst. Queries run as this
 * pool's own role, not `bento_user`.
 */
export function createCloudPool(databaseUrl: string): ReturnType<typeof createPool> {
  return createPool(databaseUrl, { max: CLOUD_POOL_MAX });
}
