import { useGenericAuth } from "@envelop/generic-auth";
import { resolveAccessToken } from "@omnidotdev/providers";
import { createGetOrganizationClaimsFromCache } from "@omnidotdev/providers/graphql";
import { QueryClient } from "@tanstack/query-core";
import ms from "ms";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { userTable } from "lib/db/schema";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { InsertUser, SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

class AuthenticationError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "AuthenticationError";
    this.code = code;
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("2m"),
    },
  },
});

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
const resolveUser: ResolveUserFn<SelectUser, GraphQLContext> = async (ctx) => {
  try {
    const accessToken = ctx.request.headers
      .get("authorization")
      ?.split("Bearer ")[1];

    // No token resolves no observer, which `protect-all` refuses
    if (!accessToken) return null;

    // Resolve token (JWT or opaque) into user claims via providers
    const claims = await queryClient.ensureQueryData({
      queryKey: ["UserInfo", { accessToken }],
      queryFn: () =>
        resolveAccessToken(accessToken, {
          authBaseUrl: AUTH_BASE_URL!,
          userinfoUrl: `${AUTH_BASE_URL}/oauth2/userinfo`,
        }),
    });

    if (!claims?.sub)
      throw new AuthenticationError(
        "Invalid access token or request failed",
        "INVALID_CLAIMS",
      );

    const insertedUser: InsertUser = {
      identityProviderId: claims.sub,
    };

    const { identityProviderId, ...rest } = insertedUser;

    const [user] = await ctx.db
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

    return user ?? null;
  } catch (err) {
    if (err instanceof AuthenticationError) {
      console.error(`[Auth] ${err.code}: ${err.message}`);
    } else {
      console.error("[Auth] Unexpected error:", err);
    }

    return null;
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
const createAuthenticationPlugin = () =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: resolveUser,
    mode: "protect-all",
  });

export default createAuthenticationPlugin;
