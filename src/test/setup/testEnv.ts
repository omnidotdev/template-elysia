/**
 * Load-time test env.
 *
 * Imported early in preload. It has no imports of its own, so under ESM import
 * hoisting it runs before any module that reads env at load time (`env.config`
 * freezes these into consts at import, so setting them in the preload body
 * after its imports would be too late)
 */

// Warden is configured so the tenant scope's Warden layer runs in tests. The
// MSW server answers its checks (allowed unless a test denies them)
process.env.AUTHZ_API_URL ??= "https://warden.test";
process.env.AUTHZ_SERVICE_KEY ??= "test-warden-service-key";

// JWT access tokens must name this audience (generateTestToken mints them for
// it). AUTH_AUDIENCE_MODE stays unset, so the API runs in `log` mode as a new
// deployment does; tests that need `enforce` pass their own verifier
process.env.AUTH_AUDIENCE ??= "https://api.template.test";

// Webhook secrets, so the webhooks mounted as the server mounts them verify
// signed deliveries (each route refuses every delivery without one)
process.env.AUTH_WEBHOOK_SECRET ??= "test-idp-webhook-secret";
process.env.BILLING_WEBHOOK_SECRET ??= "test-billing-webhook-secret";
