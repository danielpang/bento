import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer, deviceAuthorization, organization } from "better-auth/plugins";
import { and, asc, eq, isNull } from "drizzle-orm";
import {
  account,
  deviceCode,
  invitation,
  mcpConnections,
  mcpCredentials,
  mcpRunGrants,
  member,
  organization as organizationTable,
  rateLimit,
  session,
  user,
  verification,
  type Db,
} from "@bento/db";
import { authEventHook, methodFor, type AuthEvent } from "./auth-events.js";
import type { Env } from "./env.js";
import {
  deleteAccountMessage,
  invitationMessage,
  passwordResetMessage,
  verificationMessage,
  type Mailer,
} from "./mail.js";

/** A week to accept: invitations cross weekends and time zones. */
const INVITATION_DAYS = 7;

/** Long enough to survive a mail queue, short enough to be a poor stolen token. */
const LINK_HOURS = 24;

/** Roles arrive as a comma separated string. */
function roleHasOwner(role: string): boolean {
  return role.split(",").map((part) => part.trim()).includes("owner");
}

/**
 * Organizations this person still owns. Account deletion is refused until
 * each has another owner.
 */
async function ownedOrganizationNames(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ name: organizationTable.name, role: member.role })
    .from(member)
    .innerJoin(organizationTable, eq(organizationTable.id, member.organizationId))
    .where(eq(member.userId, userId));
  return rows.filter((row) => roleHasOwner(row.role)).map((row) => row.name);
}

function ownerDeletionMessage(names: string[]): string {
  if (names.length === 1) {
    return `You own ${names[0]}. Make someone else an owner first, or delete that organization.`;
  }
  return `You own ${names.length} organizations. Make someone else an owner in each, or delete them, before deleting your account.`;
}

async function refuseIfOwnsOrganization(db: Db, userId: string): Promise<void> {
  const reason = await accountDeletionBlockedReason(db, userId);
  if (!reason) return;
  throw new APIError("BAD_REQUEST", { message: reason });
}

/**
 * Exported so the HTTP layer can refuse before better-auth answers 200 and
 * mails in the background.
 */
export async function accountDeletionBlockedReason(db: Db, userId: string): Promise<string | null> {
  const names = await ownedOrganizationNames(db, userId);
  if (names.length === 0) return null;
  return ownerDeletionMessage(names);
}

/** Never fails the request that triggered it: on a mail outage the link is logged. */
async function sendOrLog(mailer: Mailer, message: Parameters<Mailer["send"]>[0], url: string): Promise<void> {
  try {
    await mailer.send(message);
  } catch (err) {
    console.error(`[mail] could not send "${message.subject}" to ${message.to}:`, err);
    console.error(`[mail] link: ${url}`);
  }
}

/**
 * Auth exists only in multi mode. The bearer plugin's requireSignature stays
 * false because the device flow hands the CLI a raw unsigned session token.
 */
/** Hooks a deployment extension fills in. */
export interface AuthHooks {
  onOrganizationDeleted?: (organizationId: string) => Promise<void>;
  /** Fires once when the account row is created. Never awaited into the sign up. */
  onUserSignedUp?: (user: { id: string; email: string; name: string; method: string; route: string }) => void;
  /** A sign in or sign up outcome from better-auth's after hook. Sign up successes come through onUserSignedUp. */
  onAuthEvent?: (event: AuthEvent) => void;
  onOrganizationCreated?: (info: { userId: string; organizationId: string }) => void;
  onOrganizationJoined?: (info: { userId: string; organizationId: string; role: string }) => void;
}

function buildAuth(env: Env, db: Db, mailer: Mailer, hooks: AuthHooks) {
  if (!env.BETTER_AUTH_SECRET) {
    throw new Error("BETTER_AUTH_SECRET is required in multi mode. Generate one with: openssl rand -hex 32");
  }

  const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
  }
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    socialProviders.github = { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET };
  }

  /**
   * Follows whether SMTP is configured, unless
   * BENTO_REQUIRE_EMAIL_VERIFICATION decides.
   */
  const requireVerification = env.BENTO_REQUIRE_EMAIL_VERIFICATION ?? Boolean(env.SMTP_HOST);

  const appUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");

  const report = authEventHook((event) => hooks.onAuthEvent?.(event));

  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    basePath: "/api/auth",
    database: drizzleAdapter(db, {
      provider: "pg",
      // Keys are better-auth model names; values are our identity-schema tables.
      schema: {
        user,
        session,
        account,
        verification,
        deviceCode,
        organization: organizationTable,
        member,
        invitation,
        rateLimit,
      },
      transaction: true,
    }),
    trustedOrigins: env.BENTO_TRUSTED_ORIGINS,
    ...(hooks.onAuthEvent
      ? {
          hooks: {
            after: createAuthMiddleware(async (ctx) => {
              report(ctx);
            }),
          },
        }
      : {}),
    /**
     * Every new session starts in the user's oldest membership's
     * organization. Otherwise only setActive writes activeOrganizationId.
     */
    databaseHooks: {
      user: {
        create: {
          async after(newUser, ctx) {
            try {
              hooks.onUserSignedUp?.({
                id: newUser.id,
                email: newUser.email,
                name: newUser.name,
                method: methodFor(ctx),
                route: ctx?.path ?? "",
              });
            } catch (err) {
              console.warn("sign up hook failed:", err);
            }
          },
        },
      },
      session: {
        create: {
          async before(newSession) {
            const [membership] = await db
              .select({ organizationId: member.organizationId })
              .from(member)
              .where(eq(member.userId, newSession.userId))
              .orderBy(asc(member.createdAt))
              .limit(1);
            return {
              data: { ...newSession, activeOrganizationId: membership?.organizationId ?? null },
            };
          },
        },
      },
    },
    /** Stored in Postgres, so the budget is shared across instances. */
    rateLimit: {
      enabled: env.BENTO_RATE_LIMIT ?? true,
      storage: "database",
      window: 60,
      max: 120,
      /**
       * Everyone behind one NAT is a single client, so the limits are sized
       * for a crowd.
       */
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60 * 60, max: 20 },
        // Invitations send mail and, through the preview endpoint, reveal
        // whether an address has an account, so they are metered.
        "/organization/invite-member": { window: 60 * 60, max: 30 },
        "/request-password-reset": { window: 60 * 60, max: 10 },
        "/reset-password": { window: 60 * 60, max: 20 },
        "/send-verification-email": { window: 60 * 60, max: 10 },
        "/delete-user": { window: 60 * 60, max: 10 },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: requireVerification,
      // With the verification gate on, the person cannot be signed in at sign
      // up.
      autoSignIn: !requireVerification,
      async sendResetPassword({ user, url }) {
        await sendOrLog(mailer, passwordResetMessage({ email: user.email, url, expiresInHours: LINK_HOURS, appUrl }), url);
      },
      resetPasswordTokenExpiresIn: LINK_HOURS * 60 * 60,
    },
    emailVerification: {
      sendOnSignUp: requireVerification,
      autoSignInAfterVerification: true,
      expiresIn: LINK_HOURS * 60 * 60,
      async sendVerificationEmail({ user, url }) {
        await sendOrLog(mailer, verificationMessage({ email: user.email, url, expiresInHours: LINK_HOURS, appUrl }), url);
      },
    },
    user: {
      deleteUser: {
        enabled: true,
        // Confirmed by email, so an open session alone cannot erase an
        // account. An owner is refused before the mail and again before the
        // delete.
        async sendDeleteAccountVerification({ user, url }) {
          await refuseIfOwnsOrganization(db, user.id);
          await sendOrLog(mailer, deleteAccountMessage({ email: user.email, url, expiresInHours: LINK_HOURS, appUrl }), url);
        },
        async beforeDelete(user) {
          await refuseIfOwnsOrganization(db, user.id);
        },
        deleteTokenExpiresIn: LINK_HOURS * 60 * 60,
      },
    },
    socialProviders,
    /**
     * Linking a GitHub identity to an existing account. allowDifferentEmails
     * covers the explicit link only, where both identities are proven.
     * Implicit linking at sign in still goes by verified address.
     */
    account: {
      accountLinking: { enabled: true, allowDifferentEmails: true },
    },
    plugins: [
      bearer(),
      deviceAuthorization({
        verificationUri: "/device",
        expiresIn: "30m",
        interval: "5s",
      }),
      // The creator becomes owner. Owners and admins can invite.
      organization({
        allowUserToCreateOrganization: true,
        organizationHooks: {
          async afterCreateOrganization({ organization: org, user: createdBy }) {
            try {
              hooks.onOrganizationCreated?.({ userId: createdBy.id, organizationId: org.id });
            } catch (err) {
              console.warn("organization created hook failed:", err);
            }
          },
          async afterAcceptInvitation({ organization: org, user: joined, member: membership }) {
            try {
              hooks.onOrganizationJoined?.({
                userId: joined.id,
                organizationId: org.id,
                role: membership.role,
              });
            } catch (err) {
              console.warn("organization joined hook failed:", err);
            }
          },
          // Before, not after: if the subscription cannot be cancelled the
          // deletion fails.
          async beforeDeleteOrganization({ organization: org }) {
            await hooks.onOrganizationDeleted?.(org.id);
          },
          // Deletes a removed member's MCP connections and ends any live
          // grant.
          async afterRemoveMember({ user: removed, organization: org }) {
            try {
              await db
                .delete(mcpCredentials)
                .where(and(eq(mcpCredentials.organizationId, org.id), eq(mcpCredentials.userId, removed.id)));
              await db
                .delete(mcpConnections)
                .where(and(eq(mcpConnections.organizationId, org.id), eq(mcpConnections.ownerId, removed.id)));
              await db
                .update(mcpRunGrants)
                .set({ revokedAt: new Date() })
                .where(
                  and(
                    eq(mcpRunGrants.organizationId, org.id),
                    eq(mcpRunGrants.actingUserId, removed.id),
                    isNull(mcpRunGrants.revokedAt),
                  ),
                );
            } catch (err) {
              // Cleanup must not fail the removal. The live membership check
              // is the boundary.
              console.error(`could not clean up MCP credentials for a removed member:`, err);
            }
          },
        },
        organizationLimit: 10,
        membershipLimit: 100,
        invitationExpiresIn: INVITATION_DAYS * 24 * 60 * 60,
        async sendInvitationEmail(data) {
          const acceptUrl = `${appUrl}/accept-invitation?id=${encodeURIComponent(data.id)}`;
          try {
            await mailer.send(
              invitationMessage({
                email: data.email,
                organizationName: data.organization.name,
                inviterName: data.inviter.user.name || data.inviter.user.email,
                role: data.role,
                acceptUrl,
                expiresInDays: INVITATION_DAYS,
                appUrl,
              }),
            );
          } catch (err) {
            // The invitation row exists, so a mail failure must not fail the
            // request.
            console.error(`[mail] could not send invitation to ${data.email}:`, err);
            console.error(`[mail] accept link: ${acceptUrl}`);
          }
        },
      }),
    ],
  });
}

/**
 * Declared explicitly: the inferred type names nested dependency types that
 * cannot be written into a .d.ts under pnpm (TS2742).
 */
export interface Auth {
  handler(request: Request): Promise<Response>;
  api: {
    getSession(input: { headers: Headers }): Promise<{
      user: { id: string };
      session: { activeOrganizationId?: string | null };
    } | null>;
  };
}

export function createAuth(env: Env, db: Db, mailer: Mailer, hooks: AuthHooks = {}): Auth | null {
  return env.BENTO_MODE === "multi" ? (buildAuth(env, db, mailer, hooks) as Auth) : null;
}
