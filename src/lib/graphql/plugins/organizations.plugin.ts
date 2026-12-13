import { createOrganizationsPlugin } from "@omnidotdev/providers/graphql";

import { getOrganizationClaimsFromCache } from "./authentication.plugin";

/**
 * Adds the caller's org-membership claims to the GraphQL context as
 * `organizations`, which the tenant scope reads. Must run after the
 * authentication plugin, which fetches the claims
 */
const organizationsPlugin = createOrganizationsPlugin({
  getOrganizationClaimsFromCache,
});

export default organizationsPlugin;
