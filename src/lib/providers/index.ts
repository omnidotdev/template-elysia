/**
 * Shared provider instances.
 *
 * Instantiates authorization and billing providers from @omnidotdev/providers
 * with app-specific configuration from environment variables.
 */

import {
  createApiKeyProvider,
  createAuthzProvider,
  createBillingProvider,
  createEventsProvider,
} from "@omnidotdev/providers";

import {
  AUTHZ_API_URL,
  AUTHZ_SERVICE_KEY,
  AUTH_BASE_URL,
  BILLING_BASE_URL,
  VORTEX_API_KEY,
  VORTEX_API_URL,
} from "lib/config/env.config";

/**
 * Warden authorization provider. Undefined when AUTHZ_API_URL is unset, in which
 * case Warden is not consulted (see lib/authz)
 */
export const authz = AUTHZ_API_URL
  ? createAuthzProvider({
      apiUrl: AUTHZ_API_URL,
      serviceKey: AUTHZ_SERVICE_KEY,
    })
  : undefined;

export const billing = createBillingProvider({
  baseUrl: BILLING_BASE_URL,
  appId: "platform",
});

export const events = createEventsProvider(
  VORTEX_API_URL && VORTEX_API_KEY
    ? {
        provider: "http",
        baseUrl: VORTEX_API_URL,
        apiKey: VORTEX_API_KEY,
        source: "platform",
      }
    : {},
);

export const apiKeys = createApiKeyProvider(
  AUTH_BASE_URL
    ? {
        provider: "gatekeeper",
        authBaseUrl: AUTH_BASE_URL,
      }
    : {},
);
