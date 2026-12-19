import { resolveAccessToken as resolveSignedAccessToken } from "@omnidotdev/providers";
import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  createAuthQueryClient,
} from "@omnidotdev/providers/graphql";
import { decodeJwt } from "jose";

import type { UserInfoClaims } from "@omnidotdev/providers";
import type { QueryClient } from "@tanstack/query-core";
import type { JWTVerifyGetKey } from "jose";

/**
 * Bearer access tokens from Gatekeeper.
 *
 * Gatekeeper is shared by every Omni product and by third-party apps people
 * approve for one product, so a token is accepted only when it was minted for
 * this API. A JWT must carry a valid signature and issuer, an `aud` naming one
 * of the API's audiences (AUTH_AUDIENCE) and a `scope` claim (never an ID
 * token), and userinfo must accept it for the same subject. A JWT minted for
 * another API, an MCP server, or only for userinfo is refused before userinfo
 * is ever called; with no audience configured every JWT is refused. An opaque
 * token (minted for a first-party client with no registered resource) is
 * accepted when userinfo accepts it. Claims are cached per token for 30
 * seconds under `["UserInfo", { accessToken }]` (read by the organizations
 * plugin), and served for up to 5 minutes while userinfo cannot answer.
 *
 * In `log` mode (AUTH_AUDIENCE_MODE) a JWT refused only for its audience is
 * still accepted the old way (signature and issuer, then userinfo) and a
 * warning names its `aud` and `azp`, so a rollout can confirm no real caller
 * sends one before `enforce` refuses them
 */

/** What a JWT minted for another audience gets */
export type AudienceMode = "log" | "enforce";

const AUDIENCE_MODES: readonly AudienceMode[] = ["log", "enforce"];

/**
 * Read the audience mode.
 * @param value - The AUTH_AUDIENCE_MODE value.
 * @returns The mode, `log` when unset.
 * @throws On any other value, so a typo never silently changes which tokens
 * are accepted.
 */
export const parseAudienceMode = (value: string | undefined): AudienceMode => {
  if (!value) return "log";
  if ((AUDIENCE_MODES as readonly string[]).includes(value))
    return value as AudienceMode;

  throw new Error(
    `AUTH_AUDIENCE_MODE must be one of ${AUDIENCE_MODES.join(", ")} (got "${value}")`,
  );
};

interface AccessTokenResolverOptions {
  /** Base URL of Gatekeeper, also the expected issuer */
  authBaseUrl: string;
  /** Audiences a JWT must name in its `aud` (none = every JWT is refused) */
  audiences: readonly string[];
  /** What a JWT minted for another audience gets */
  mode: AudienceMode;
  /** The claims cache, shared with the organizations plugin */
  queryClient?: QueryClient;
  /** Key set override (tests) */
  jwks?: JWTVerifyGetKey;
  /** Fetch override (tests) */
  fetch?: typeof fetch;
  /** The old signature, issuer and userinfo check `log` mode falls back to */
  resolveForeignAudience?: (token: string) => Promise<UserInfoClaims>;
  /** Where the `log` mode warning goes (tests) */
  warn?: (message: string) => void;
}

/** A claim as it appears in the log line, never the token */
const describeClaim = (value: unknown): string => JSON.stringify(value ?? null);

/**
 * Create the access token resolver.
 * @param options - Gatekeeper's URL, the accepted audiences and the mode.
 * @returns The resolver and the claims cache it writes.
 */
export const createAccessTokenResolver = ({
  authBaseUrl,
  audiences,
  mode,
  queryClient = createAuthQueryClient(),
  jwks,
  fetch,
  resolveForeignAudience = (token) =>
    resolveSignedAccessToken(token, {
      authBaseUrl,
      userinfoUrl: `${authBaseUrl.replace(/\/+$/, "")}/oauth2/userinfo`,
    }),
  warn = console.warn,
}: AccessTokenResolverOptions) => {
  const verifier = createAccessTokenVerifier({
    authBaseUrl,
    audience: audiences,
    queryClient,
    jwks,
    fetch,
  });

  /**
   * Accept a JWT minted for another audience the old way (`log` mode only).
   * An ID token is still refused, and userinfo must describe the token's own
   * subject. The claims land in the same cache entry, so the warning is
   * logged once per cache window, not on every request
   */
  const acceptForeignAudience = async (
    token: string,
  ): Promise<UserInfoClaims> => {
    let payload: ReturnType<typeof decodeJwt>;
    try {
      payload = decodeJwt(token);
    } catch {
      throw new AuthenticationError(
        "Access token is malformed",
        ACCESS_TOKEN_ERROR.invalidToken,
      );
    }

    if (typeof payload.scope !== "string")
      throw new AuthenticationError(
        "Token is not an access token",
        ACCESS_TOKEN_ERROR.notAccessToken,
      );

    const claims = await queryClient.fetchQuery({
      queryKey: ["UserInfo", { accessToken: token }],
      queryFn: async () => {
        const resolved = await resolveForeignAudience(token);
        warn(
          `[auth] AUTH_AUDIENCE_MODE=log accepted an access token minted for another audience: aud=${describeClaim(payload.aud)} azp=${describeClaim(payload.azp)}`,
        );
        return resolved;
      },
    });

    if (claims.sub !== payload.sub) {
      queryClient.removeQueries({
        queryKey: ["UserInfo", { accessToken: token }],
        exact: true,
      });
      throw new AuthenticationError(
        "Userinfo subject does not match the token",
        ACCESS_TOKEN_ERROR.subjectMismatch,
      );
    }

    return claims;
  };

  /**
   * Resolve a bearer token (JWT or opaque) into the caller's userinfo claims.
   * @param token - The bearer token.
   * @returns The userinfo claims.
   * @throws {AuthenticationError} When the token is refused or cannot be
   * checked (`code` in ACCESS_TOKEN_ERROR; USERINFO_UNAVAILABLE is an outage).
   */
  const resolveAccessToken = async (token: string): Promise<UserInfoClaims> => {
    try {
      return (await verifier.verify(token)).claims;
    } catch (err) {
      // with no audience configured there is nothing a JWT could be minted
      // for, so even `log` mode refuses it
      if (
        mode === "log" &&
        audiences.length > 0 &&
        err instanceof AuthenticationError &&
        err.code === ACCESS_TOKEN_ERROR.invalidAudience
      )
        return acceptForeignAudience(token);

      throw err;
    }
  };

  return { resolveAccessToken, queryClient };
};
