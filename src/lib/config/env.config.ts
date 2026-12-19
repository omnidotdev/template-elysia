import { parseAudienceMode } from "lib/auth/accessToken";

/**
 * Environment variables.
 *
 * Read through a `process.env` alias rather than a destructuring export or the
 * literal `process.env.NODE_ENV`. Two bundler pitfalls this avoids under
 * `bun build --target node`:
 *   1. `export const { ... } = process.env` compiles to a deferred destructuring
 *      assignment that throws `ReferenceError: X is not defined` at runtime,
 *      crash-looping the production server
 *   2. the literal `process.env.NODE_ENV` is inlined to a build-time constant,
 *      which freezes NODE_ENV and can wrongly enable dev-only behavior (e.g.
 *      local TLS) in production
 * Aliasing keeps every read at runtime
 */
const env = process.env;

export const NODE_ENV = env.NODE_ENV;
export const PORT = env.PORT ?? 4000;
// https://stackoverflow.com/a/68578294
export const HOST = env.HOST ?? "0.0.0.0";
export const DATABASE_URL = env.DATABASE_URL;
export const AUTH_BASE_URL = env.AUTH_BASE_URL ?? "https://localhost:8000";
/**
 * Audiences a JWT access token must name in its `aud` (lib/auth/accessToken):
 * this API's registered Gatekeeper resource, e.g. https://api.example.omni.dev,
 * plus the resource of any other first-party caller that forwards its own
 * token here. Comma list. Unset = every JWT is refused and only opaque tokens
 * (validated by userinfo) are accepted
 */
export const AUTH_AUDIENCES = (env.AUTH_AUDIENCE ?? "")
  .split(",")
  .map((audience) => audience.trim())
  .filter(Boolean);
if (!AUTH_AUDIENCES.length)
  console.warn(
    "AUTH_AUDIENCE not set, every JWT access token is refused (only opaque tokens are accepted)",
  );
/**
 * What a JWT minted for another audience gets (AUTH_AUDIENCE_MODE): `log`
 * (default) still accepts it the old way and logs its `aud` and `azp`,
 * `enforce` refuses it. Every other refusal applies in both modes. An unknown
 * value fails boot
 */
export const AUTH_AUDIENCE_MODE = parseAudienceMode(env.AUTH_AUDIENCE_MODE);
if (AUTH_AUDIENCES.length && AUTH_AUDIENCE_MODE === "log")
  console.warn(
    "AUTH_AUDIENCE_MODE not set to enforce, access tokens minted for another audience are accepted and logged",
  );
/**
 * GraphQL query cost limit. Optional: when unset or malformed the armor plugin
 * falls back to its DEFAULT_MAX_COST, never to no limit
 */
export const GRAPHQL_MAX_COMPLEXITY_COST = env.GRAPHQL_MAX_COMPLEXITY_COST;
if (!GRAPHQL_MAX_COMPLEXITY_COST)
  console.warn(
    "GRAPHQL_MAX_COMPLEXITY_COST not set, using the default query cost limit",
  );
export const CORS_ALLOWED_ORIGINS = env.CORS_ALLOWED_ORIGINS;
/**
 * Browser origins allowed by CORS. Optional: when unset the API still boots
 * (degrades gracefully per the startup-warnings convention) and defaults to the
 * local app origin, logging a warning. Set it explicitly in production.
 */
export const corsAllowedOrigins = ((): string[] => {
  if (!CORS_ALLOWED_ORIGINS) {
    console.warn(
      "CORS_ALLOWED_ORIGINS not set, defaulting to https://localhost:3000",
    );
    return ["https://localhost:3000"];
  }
  return CORS_ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
})();
/** Secret for verifying auth webhook signatures */
export const AUTH_WEBHOOK_SECRET = env.AUTH_WEBHOOK_SECRET;
/** Secret for verifying billing webhook signatures */
export const BILLING_WEBHOOK_SECRET = env.BILLING_WEBHOOK_SECRET;
/** Billing/entitlements service base URL */
export const BILLING_BASE_URL = env.BILLING_BASE_URL;
/**
 * Warden (authorization PDP) API URL. Optional: tenant access is always scoped
 * by the caller's org-membership claims, and Warden can only add denials on
 * top of them (see lib/authz)
 */
export const AUTHZ_API_URL = env.AUTHZ_API_URL;
/** Service key Warden requires on permission checks */
export const AUTHZ_SERVICE_KEY = env.AUTHZ_SERVICE_KEY;
/** Enable authorization checks */
export const AUTHZ_ENABLED = env.AUTHZ_ENABLED;
/** Vortex event streaming API URL */
export const VORTEX_API_URL = env.VORTEX_API_URL;
/** Vortex event streaming API key */
export const VORTEX_API_KEY = env.VORTEX_API_KEY;
/** Shared secret for service-to-service auth */
export const INTERNAL_SERVICE_KEY = env.INTERNAL_SERVICE_KEY;
/** Organization ID for service-key authenticated requests */
export const SERVICE_ORGANIZATION_ID = env.SERVICE_ORGANIZATION_ID;

export const isDevEnv = NODE_ENV === "development",
  isProdEnv = NODE_ENV === "production";

if (!AUTHZ_API_URL)
  console.warn(
    "AUTHZ_API_URL not set, Warden disabled (org-membership claims still scope every request)",
  );
if (AUTHZ_API_URL && !AUTHZ_SERVICE_KEY)
  console.warn(
    "AUTHZ_SERVICE_KEY not set, Warden checks will be rejected and fall back to the org-membership claims",
  );
if (AUTHZ_API_URL && env.WARDEN_ENFORCE !== "true")
  console.warn(
    "WARDEN_ENFORCE not set, Warden runs in shadow mode (org-access denials logged, not enforced)",
  );
