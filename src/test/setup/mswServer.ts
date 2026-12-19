import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { AUTH_AUDIENCES, AUTH_BASE_URL } from "lib/config/env.config";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";

export const TEST_USER_ID = "e5d5d4ce-1ee4-42c0-b223-7ad2173a4616";

/**
 * Default test user returned by mocked OIDC endpoint.
 * Use this constant for consistent test assertions.
 */
export const TEST_USER = {
  id: TEST_USER_ID,
  email: "test@example.com",
  name: "Test User",
} as const;

/**
 * Test key pair for JWT signing/verification.
 * Generated once and reused for all tests.
 */
const testKeyPair = await generateKeyPair("EdDSA");
const testPublicJwk = await exportJWK(testKeyPair.publicKey);
testPublicJwk.kid = "test-key-id";
testPublicJwk.use = "sig";
testPublicJwk.alg = "EdDSA";

/**
 * Generate a valid test JWT: an access token Gatekeeper minted for this API
 * (its audience and the userinfo endpoint, and a scope). Pass `aud` or
 * `scope` to override them.
 */
export const generateTestToken = async (
  claims: { sub: string } & Record<string, unknown> = { sub: TEST_USER_ID },
): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    aud: [...AUTH_AUDIENCES, `${AUTH_BASE_URL}/oauth2/userinfo`],
    scope: "openid profile email organization",
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "test-key-id" })
    .setIssuer(AUTH_BASE_URL)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(testKeyPair.privateKey);
};

/**
 * Pre-generated test token for convenience.
 */
export const TEST_TOKEN = await generateTestToken();

/** Warden check base URL, set by the load-time test env */
const WARDEN_URL = process.env.AUTHZ_API_URL ?? "https://warden.test";

/**
 * Warden checks to deny, as `user:<sub>|<relation>|organization:<id>`. Every
 * other check is allowed
 */
export const wardenDenials = new Set<string>();

/**
 * Create a MSW server with mocked OIDC calls.
 */
export const mswServer = setupServer(
  // Mock JWKS endpoints for JWT verification (Gatekeeper serves /jwks, the
  // access token verifier's default)
  http.get(`${AUTH_BASE_URL}/jwks`, () =>
    HttpResponse.json({ keys: [testPublicJwk] }),
  ),
  http.get(`${AUTH_BASE_URL}/.well-known/jwks.json`, () => {
    return HttpResponse.json({
      keys: [testPublicJwk],
    });
  }),

  // Mock userinfo endpoint
  http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, async ({ request }) => {
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";

    if (!token || token === "bad") {
      return HttpResponse.json({ error: "invalid_token" }, { status: 401 });
    }

    return HttpResponse.json({
      sub: TEST_USER.id,
      email: TEST_USER.email,
      name: TEST_USER.name,
    });
  }),

  // Mock Warden permission checks
  http.post(`${WARDEN_URL}/check`, async ({ request }) => {
    const { user, relation, object } = (await request.json()) as {
      user: string;
      relation: string;
      object: string;
    };

    return HttpResponse.json({
      allowed: !wardenDenials.has(`${user}|${relation}|${object}`),
    });
  }),
);
