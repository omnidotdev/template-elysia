/**
 * Warden authorization.
 *
 * Thin wrapper around the `@omnidotdev/providers` Warden provider. Checks run
 * against the shared model's `organization` type only: every org-owned row
 * belongs to exactly one organization, so access to it is access to its
 * organization (`member` to manage content, `admin` for configuration). The
 * service writes no tuples of its own; the org-membership tuples these checks
 * read are owned and reconciled by Gatekeeper.
 *
 * Warden is layered on top of the verified org-membership claims (the tenant
 * scope plan plugin), which stay the baseline gate. The Warden layer can only
 * ADD denials, never widen access. Failure mode (see {@link isDeniedByWarden}):
 *
 * - Warden unreachable or erroring: fail open to the claims decision, so an
 *   authz outage never locks an owner or admin out of their own organization
 * - Warden denies, `WARDEN_ENFORCE=true`: hard deny
 * - Warden denies, not enforced: shadow mode, logged only, until org-membership
 *   tuple coverage is verified for the environment
 * - `AUTHZ_API_URL` unset: Warden is not consulted at all
 */

import { authz } from "lib/providers";

import type { WardenRelation } from "@omnidotdev/providers";

/** A user-assignable relation on the shared `organization` type */
type OrganizationRelation = WardenRelation<"organization">;

/**
 * Whether an explicit Warden denial is enforced rather than only logged. Read
 * from the environment at call time so it can be flipped (and tested) without
 * re-importing config
 */
const isWardenEnforced = (): boolean => process.env.WARDEN_ENFORCE === "true";

/** One org-access decision to put to Warden */
interface WardenOrgCheck {
  /** Warden subject: the IDP user id (OIDC `sub`), not the local user PK */
  userId: string | null | undefined;
  organizationId: string;
  relation: OrganizationRelation;
}

/** Injectable collaborators, defaulted to the live provider and env */
interface WardenOrgCheckDeps {
  /** Warden check, or undefined when Warden is not configured */
  check?: (
    userId: string,
    resourceType: "organization",
    resourceId: string,
    permission: OrganizationRelation,
  ) => Promise<boolean>;
  enforced?: () => boolean;
}

/** The live Warden check, used only while a provider is configured */
const liveCheck: NonNullable<WardenOrgCheckDeps["check"]> = (
  userId,
  resourceType,
  resourceId,
  permission,
) => authz!.checkPermission(userId, resourceType, resourceId, permission);

/**
 * Decide whether Warden denies a caller the org-membership claims already
 * admitted.
 *
 * Call this only AFTER the claims gate has passed: it never grants access, it
 * can only take it away. Returns true only for an explicit Warden denial while
 * `WARDEN_ENFORCE=true`. A denial in shadow mode is logged and returns false.
 * An unreachable or erroring Warden is logged and returns false (fail open to
 * the claims decision), so an authz outage can never lock an owner or admin
 * out. A caller with no IDP id is not checked
 */
export const isDeniedByWarden = async (
  { userId, organizationId, relation }: WardenOrgCheck,
  {
    check = authz ? liveCheck : undefined,
    enforced = isWardenEnforced,
  }: WardenOrgCheckDeps = {},
): Promise<boolean> => {
  if (!userId || !check) return false;

  let allowed: boolean;
  try {
    allowed = await check(userId, "organization", organizationId, relation);
  } catch (error) {
    console.warn(
      "[authz] Warden check unavailable, falling back to the org-membership claims:",
      error instanceof Error ? error.message : error,
    );
    return false;
  }

  if (allowed) return false;

  const context = { userId, organizationId, relation };
  if (enforced()) {
    console.warn("[authz] Warden denied org access", context);
    return true;
  }

  console.warn(
    "[authz] Warden denied org access the claims allowed (shadow mode; set WARDEN_ENFORCE=true to enforce)",
    context,
  );
  return false;
};
