import { eq } from "drizzle-orm";

import { userTable } from "lib/db/schema";

import type { dbPool } from "lib/db";

type Db = typeof dbPool;

/**
 * Delete what this product keeps for the Gatekeeper account
 * `identityProviderId`, in one transaction. The template keeps a user row and
 * the posts that cascade off it, all of it the person's own.
 *
 * Gatekeeper redelivers `user.deleted` about 21 minutes after the first send,
 * so this must be idempotent: a second run finds no user and changes nothing.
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
 * - Lock rows in one fixed order (e.g. workspace rows by id, then member rows)
 *   shared with `organization.deleted`, since Gatekeeper sends both at once
 *   for a personal workspace
 * @returns Whether a user was deleted
 */
export const deleteAccountData = (
  db: Db,
  identityProviderId: string,
): Promise<boolean> =>
  db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
      .for("update");

    if (!user) return false;

    await tx.delete(userTable).where(eq(userTable.id, user.id));

    return true;
  });
