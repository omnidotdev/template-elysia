/**
 * Tenancy rules for the generated GraphQL CRUD.
 *
 * Every row has exactly one owner, either an organization (a Gatekeeper
 * workspace, whose id arrives in the caller's org-membership claims) or a
 * single user:
 *
 * - `workspace`: its `organization_id`
 * - `post`: its author (`author_id`), a row only its author may see or change
 * - `user`: the user itself, read by its owner only and never written through
 *   GraphQL (rows are created and refreshed at sign-in)
 *
 * The caller's memberships come from the verified org-membership claims on the
 * access token (the `organizations` GraphQL context). Reads are filtered to
 * those organizations (or the caller's own rows) by the tenant scope plan
 * plugin; every write is checked here before it runs (ownership or membership,
 * then role, then Warden), and its plan only proceeds when this resolves.
 *
 * Adding a table: give it an owner below (`resolveOwner`), then register its
 * reads, relations, and mutations in the tenant scope plugin and freeze its
 * tenant, parent, and author columns there. The schema surface test fails
 * until every generated read and write is scoped
 */

import { sql } from "drizzle-orm";
import { GraphQLError } from "graphql";

import { isDeniedByWarden } from "lib/authz";
import { dbPool } from "lib/db";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { SelectUser } from "lib/db/schema";

/**
 * What a mutation key can name. `organization` and `user` keys are owner ids
 * themselves (organizations live in Gatekeeper, so there is no local row to
 * look up); the rest are rows whose owner is resolved from the database
 */
export type TenantTable = "organization" | "user" | "workspace" | "post";

/** Roles that may administer an organization (owners hold admin in Warden) */
const ADMIN_ROLES: readonly string[] = ["owner", "admin"];

/**
 * How a generated mutation names the row whose owner it touches. For an update
 * or delete that is the target row; for a create it is the new row's parent
 * (or, for a row owned by its author alone, the author)
 */
export interface MutationRule {
  /** Table of the row the key identifies */
  table: TenantTable;
  /** Path of the key within the mutation's `input` argument */
  keyPath: string[];
  /** `rowId`: a raw UUID; `nodeId`: a Relay global id of `typeName` */
  keyKind: "rowId" | "nodeId";
  /** GraphQL type a `nodeId` key must name */
  typeName?: string;
  /** Require an owner or admin role in the organization, not just membership */
  admin: boolean;
  /**
   * Path within `input` of a user id that must be the caller's own, for an
   * org-owned row that also records its author (e.g. `["document",
   * "authorId"]` on a create)
   */
  selfPath?: string[];
}

/** The owner of a row */
type Owner = { organizationId: string } | { userId: string };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a value is a UUID string */
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

/** Read the value at a path of a plain input object */
const valueAt = (input: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      value && typeof value === "object"
        ? (value as Record<string, unknown>)[key]
        : undefined,
    input,
  );

/**
 * Decode a Relay global id (the default `base64JSON` codec, encoded as
 * `base64(JSON.stringify([typeName, primaryKey]))`) into its primary key, or
 * null when it is malformed or names another type
 */
export const decodeNodeId = (id: unknown, typeName: string): string | null => {
  if (typeof id !== "string" || !id) return null;

  try {
    const decoded = JSON.parse(Buffer.from(id, "base64").toString("utf8"));

    if (!Array.isArray(decoded) || decoded[0] !== typeName) return null;

    return isUuid(decoded[1]) ? decoded[1] : null;
  } catch {
    return null;
  }
};

/** Organization ids of the caller's memberships, for read filters */
export const organizationIdsOf = (
  organizations: OrganizationClaim[] | null | undefined,
): string[] => (organizations ?? []).map((org) => org.id).filter(isUuid);

/** The caller's own user id, for reads of user-owned rows */
export const observerIdsOf = (
  observer: SelectUser | null | undefined,
): string[] => (observer?.id ? [observer.id] : []);

/**
 * Resolve the owner of a row, or null when there is no such row. Reads
 * through the unscoped pool on purpose: tenancy is enforced by the caller of
 * this lookup, not by the database
 */
const resolveOwner = async (
  table: TenantTable,
  key: string,
): Promise<Owner | null> => {
  if (!isUuid(key)) return null;

  switch (table) {
    case "organization":
      return { organizationId: key };
    case "user":
      return { userId: key };
    case "workspace": {
      const { rows } = await dbPool.execute<{ organization_id: string }>(
        sql`SELECT organization_id FROM workspace WHERE id = ${key}`,
      );

      return rows[0] ? { organizationId: rows[0].organization_id } : null;
    }
    case "post": {
      const { rows } = await dbPool.execute<{ author_id: string }>(
        sql`SELECT author_id FROM post WHERE id = ${key}`,
      );

      return rows[0] ? { userId: rows[0].author_id } : null;
    }
    default:
      // Unknown table: own nothing rather than everything
      return null;
  }
};

const notFound = () =>
  new GraphQLError("Not found", {
    extensions: { code: "NOT_FOUND", http: { status: 404 } },
  });

const forbidden = () =>
  new GraphQLError("Forbidden", {
    extensions: { code: "FORBIDDEN", http: { status: 403 } },
  });

const unauthenticated = () =>
  new GraphQLError("Unauthorized", {
    extensions: { code: "UNAUTHENTICATED", http: { status: 401 } },
  });

/**
 * Refuse a generated mutation unless the caller may write to the owner of its
 * target (or, for a create, its parent or author).
 *
 * - No observer: UNAUTHENTICATED
 * - Missing or malformed key, no such row, a row owned by another user, or an
 *   organization the caller is not a member of: NOT_FOUND, so another tenant's
 *   rows are never confirmed
 * - A member lacking the admin role an admin mutation needs, or creating a row
 *   on someone else's behalf: FORBIDDEN
 * - Warden denies (enforced): NOT_FOUND for `member`, FORBIDDEN for `admin`
 */
export const authorizeMutation = async (
  rule: MutationRule,
  input: unknown,
  observer: SelectUser | null | undefined,
  organizations: OrganizationClaim[] | null | undefined,
): Promise<void> => {
  if (!observer) throw unauthenticated();

  const rawKey = valueAt(input, rule.keyPath);
  const key =
    rule.keyKind === "nodeId"
      ? decodeNodeId(rawKey, rule.typeName ?? "")
      : isUuid(rawKey)
        ? rawKey
        : null;

  if (!key) throw notFound();

  const owner = await resolveOwner(rule.table, key);

  if (!owner) throw notFound();

  // A user-owned row: only its owner may touch it
  if ("userId" in owner) {
    if (owner.userId !== observer.id) throw notFound();

    return;
  }

  const { organizationId } = owner;
  const claim = (organizations ?? []).find((org) => org.id === organizationId);

  if (!claim) throw notFound();

  if (
    rule.admin &&
    !(claim.roles ?? []).some((role) => ADMIN_ROLES.includes(role))
  )
    throw forbidden();

  if (rule.selfPath && valueAt(input, rule.selfPath) !== observer.id)
    throw forbidden();

  const relation = rule.admin ? "admin" : "member";

  if (
    await isDeniedByWarden({
      userId: observer.identityProviderId,
      organizationId,
      relation,
    })
  )
    throw relation === "admin" ? forbidden() : notFound();
};
