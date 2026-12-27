import { useGenericAuth } from "@envelop/generic-auth";
import { upsertActiveUser } from "@omnidotdev/providers/deleted-identity";
import {
  AuthenticationError,
  createAccessTokenVerifier,
  createAuthQueryClient,
  createGetOrganizationClaimsFromCache,
  resolveAccessTokenMode,
} from "@omnidotdev/providers/graphql";
import { eq } from "drizzle-orm";

import {
  AUTH_AUDIENCES,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
} from "lib/config/env.config";
import { userTable } from "lib/db/schema";
import { isTokenRefused, sessionUnavailable } from "lib/graphql/sessionErrors";
import describeError from "lib/logging/describeError";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type {
  AccessTokenVerifier,
  AccessTokenVerifierConfig,
} from "@omnidotdev/providers/graphql";
import type { InsertUser, SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

// Without an audience every JWT would be refused in `enforce` mode and
// accepted unchecked in `log` mode, so the API refuses to start
if (!AUTH_AUDIENCES.length)
  throw new Error(
    "AUTH_AUDIENCE is required: set it to this API's Gatekeeper resource, e.g. https://api.example.omni.dev",
  );

/** Rollout mode, resolved once so an unset value warns once */
const accessTokenMode = resolveAccessTokenMode(AUTH_AUDIENCE_MODE);

/**
 * Userinfo claims are cached per token for 30 seconds under
 * `["UserInfo", { accessToken }]`, so a token Gatekeeper stops honoring
 * (expired, or revoked at sign-out) stops authenticating within 30 seconds
 */
const queryClient = createAuthQueryClient();

/**
 * Create the Gatekeeper access token check for this API. Gatekeeper is shared
 * by every Omni product and by third-party apps people approve for one
 * product, so a JWT must name one of `AUTH_AUDIENCE` and carry a `scope` (so
 * an ID token is refused), and an opaque token must come from one of
 * `AUTH_CLIENT_IDS` when that is set. In `log` mode (the default while
 * `AUTH_AUDIENCE_MODE` is unset) a token refused only by that policy is still
 * accepted and logged once per audience and client
 * @param overrides - Verifier config overrides (tests)
 */
export const createApiAccessTokenVerifier = (
  overrides: Partial<AccessTokenVerifierConfig> = {},
): AccessTokenVerifier =>
  createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    audience: AUTH_AUDIENCES,
    clientIds: AUTH_CLIENT_IDS,
    mode: accessTokenMode,
    queryClient,
    ...overrides,
  });

const defaultVerifier = createApiAccessTokenVerifier();

/**
 * Organization claims of a token's cached userinfo (empty when the token did
 * not resolve), read by the organizations plugin after authentication
 */
export const getOrganizationClaimsFromCache =
  createGetOrganizationClaimsFromCache(queryClient);

/**
 * Validate user session and resolve user if successful.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const createResolveUser =
  (verifier: AccessTokenVerifier): ResolveUserFn<SelectUser, GraphQLContext> =>
  async (ctx) => {
    try {
      const accessToken = ctx.request.headers
        .get("authorization")
        ?.split("Bearer ")[1];

      // No token resolves no observer, which `protect-all` refuses
      if (!accessToken) return null;

      // Resolve token (JWT or opaque) into user claims
      const { claims } = await verifier.verify(accessToken);

      if (!claims?.sub)
        throw new AuthenticationError(
          "Invalid access token or request failed",
          "INVALID_CLAIMS",
        );

      const insertedUser: InsertUser = {
        identityProviderId: claims.sub,
      };

      const { identityProviderId, ...rest } = insertedUser;

      // An existing user is used as is, with no lock: `deleteAccountData`
      // records the deletion and deletes the user in one transaction, so a
      // user found here belongs to an account not yet deleted. Every other
      // path that creates a user row must go through `upsertActiveUser`, or
      // the lookup-first path lets a deleted account back in
      const [existing] = await ctx.db
        .select()
        .from(userTable)
        .where(eq(userTable.identityProviderId, identityProviderId));

      if (existing) return existing;

      // A missing user is created under the identity lock it shares with
      // `deleteAccountData`, and refused (null, so `protect-all` rejects the
      // request) when the account was deleted: its token can outlive the
      // deletion (cached claims, an unexpired JWT) and must not create the
      // user again
      const user = await upsertActiveUser(
        ctx.db,
        identityProviderId,
        async (tx) => {
          const [upserted] = await tx
            .insert(userTable)
            .values(insertedUser)
            .onConflictDoUpdate({
              target: userTable.identityProviderId,
              set: {
                ...rest,
                updatedAt: new Date().toISOString(),
              },
            })
            .returning();

          return upserted;
        },
      );

      if (!user)
        console.warn("[Auth] Sign-in refused: the account was deleted");

      return user ?? null;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        console.error(`[Auth] ${err.code}: ${err.message}`);
      } else {
        console.error("[Auth] Unexpected error:", describeError(err));
      }

      // A refused token reads as signed out. Anything else (the identity
      // provider or the database failing) says nothing about the caller, so the
      // request fails and their session is kept
      if (isTokenRefused(err)) return null;

      throw sessionUnavailable();
    }
  };

/**
 * Create authentication plugin.
 *
 * Always `protect-all`: every operation needs a valid access token, whatever
 * the environment, so a missing setting can never open the API to anonymous
 * callers. Only introspection fields are exempt (introspection itself is
 * disabled in production)
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const createAuthenticationPlugin = (
  verifier: AccessTokenVerifier = defaultVerifier,
) =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: createResolveUser(verifier),
    mode: "protect-all",
  });

export default createAuthenticationPlugin;
