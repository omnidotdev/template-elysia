import { recordDeletedIdentity } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";

import { userTable } from "lib/db/schema";

import type { dbPool } from "lib/db";

type Db = typeof dbPool;

/** Gatekeeper user ids, as the user table stores them (a uuid column) */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Delete what this product keeps for the Gatekeeper account
 * `identityProviderId`, in one transaction. The template keeps a user row and
 * the posts that cascade off it, all of it the person's own.
 *
 * The account is recorded as deleted first, in the same `read committed`
 * transaction (the guard needs it, whatever the database default), which
 * takes the identity lock before any row lock: a sign-in creating the user
 * (`upsertActiveUser` in the authentication plugin) either committed before
 * this reads the user, so it is deleted here, or waits and is then refused.
 * Without the record, a token still valid after the deletion (cached claims,
 * an unexpired JWT) would create the user again.
 *
 * Gatekeeper redelivers `user.deleted` about 21 minutes after the first send,
 * so this must be idempotent: a second run finds the record and no user, and
 * changes nothing.
 *
 * TODO: product-specific deletion. Before shipping a product, decide for every
 * table that references the user (or copies its email or name):
 * - Delete what is the person's own: profile, preferences, likes, follows,
 *   votes, memberships, presence, pending invitations to their email, and any
 *   PII copied elsewhere (e.g. member rows holding email or name)
 * - Keep content that belongs to a team workspace, which other members rely
 *   on: make its creator column nullable with `onDelete: "set null"` (through
 *   `bun db:generate`) so it is detached, not deleted. When personal and team
 *   content cannot be told apart, keep and detach
 * - Never delete workspace data here from a locally stored "personal" flag:
 *   it can be stale. A personal workspace's data goes with its
 *   `organization.deleted` (see `handleOrganizationDeleted`)
 * - Lock rows in one fixed order (the identity lock first, then e.g.
 *   workspace rows by id, then member rows) shared with
 *   `organization.deleted`, since Gatekeeper sends both at once for a
 *   personal workspace
 * - Every other path that creates a user row (invites, assignment stubs,
 *   event consumers) must go through `upsertActiveUser`, or sign-in's
 *   lookup-first path lets a deleted account back in
 * @returns Whether a user was deleted
 */
export const deleteAccountData = (
  db: Db,
  identityProviderId: string,
): Promise<boolean> =>
  db.transaction(
    async (tx) => {
      await recordDeletedIdentity(tx, identityProviderId);

      // The user table stores Gatekeeper ids as uuids, so any other id was never
      // kept (and would fail the uuid comparison)
      if (!UUID.test(identityProviderId)) return false;

      const [user] = await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(eq(userTable.identityProviderId, identityProviderId))
        .for("update");

      if (!user) return false;

      await tx.delete(userTable).where(eq(userTable.id, user.id));

      return true;
    },
    { isolationLevel: "read committed" },
  );
