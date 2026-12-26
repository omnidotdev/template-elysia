/**
 * IDP webhook handler for Gatekeeper identity events.
 *
 * `user.deleted` deletes what the product keeps for the account (see
 * `deleteAccountData`); `organization.deleted` is where a workspace's data,
 * a personal workspace's included, is deleted. Extend both for the product's
 * own tables
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia } from "elysia";

import { AUTH_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db";
import describeError from "lib/logging/describeError";
import { deleteAccountData } from "./accountDeletion";

type Db = typeof dbPool;

/** Gatekeeper user ids, as the user table stores them (a uuid column) */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids Gatekeeper issues; anything else is refused before touching data */
const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `signature` is the hex HMAC-SHA256 of `body` under `secret` */
const verifySignature = (
  body: string,
  signature: string,
  secret: string,
): boolean => {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/** Delete what the product keeps for a deleted Gatekeeper account */
const handleUserDeleted = async (db: Db, userId: string): Promise<void> => {
  // The user table stores Gatekeeper ids as uuids, so any other id was never
  // kept (and would fail the uuid comparison)
  const deleted = UUID.test(userId)
    ? await deleteAccountData(db, userId)
    : false;

  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "user.deleted",
      userId,
      deleted,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Handle organization deletion. Must be idempotent, like `user.deleted`
 *
 * TODO: delete the workspace's data here (its personal workspace's too: this
 * is how a deleted account's personal-workspace data goes), locking rows in
 * the same order as `deleteAccountData`. Never touch the platform workspace
 */
const handleOrganizationDeleted = async (
  organizationId: string,
): Promise<void> => {
  // biome-ignore lint/suspicious/noConsole: structured logging
  console.log(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "organization.deleted",
      organizationId,
      timestamp: new Date().toISOString(),
    }),
  );
};

interface IdpWebhookDeps {
  db: Db;
  /** The secret Vortex signs deliveries with; unset refuses every delivery */
  secret: string | undefined;
}

/**
 * Build `POST /idp` (mounted under `/webhooks`): Gatekeeper identity events,
 * delivered by Vortex in the flat shape
 * `{ "eventType": ..., "userId" | "organizationId": ... }` and signed in
 * `x-idp-signature` (hex HMAC-SHA256 of the raw body).
 *
 * Other events are acknowledged and ignored. Unsigned or wrongly signed
 * deliveries are a 401, an unset `AUTH_WEBHOOK_SECRET` a 503 (never processed
 * unverified), a known event without its id a 400 (dead-lettered rather than
 * dropped), and a failed deletion a 500 so Vortex retries it
 */
export const createIdpWebhook = ({ db, secret }: IdpWebhookDeps) =>
  new Elysia().post(
    "/idp",
    async ({ body: rawBody, request, status }) => {
      // Fail closed: without a secret the caller cannot be authenticated
      if (!secret) {
        console.warn(
          "AUTH_WEBHOOK_SECRET not set, rejecting unverifiable identity webhook",
        );
        return status(503, { error: "Webhook secret not configured" });
      }

      // The signature covers the raw bytes, so take the body as text: the
      // global rate limiter's hook makes Elysia parse a JSON body before this
      // runs, after which `request.text()` fails with "Body already used"
      const body = typeof rawBody === "string" ? rawBody : "";
      const signature = request.headers.get("x-idp-signature");

      if (!signature || !verifySignature(body, signature, secret))
        return status(401, { error: "Invalid signature" });

      let event: unknown;
      try {
        event = JSON.parse(body);
      } catch {
        return status(400, { error: "Invalid body" });
      }

      if (typeof event !== "object" || event === null || Array.isArray(event))
        return status(400, { error: "Invalid body" });

      const { eventType, userId, organizationId } = event as Record<
        string,
        unknown
      >;

      if (eventType !== "user.deleted" && eventType !== "organization.deleted")
        return { received: true };

      const id = eventType === "user.deleted" ? userId : organizationId;
      if (typeof id !== "string" || !ID.test(id))
        return status(400, { error: "Invalid id" });

      try {
        if (eventType === "user.deleted") await handleUserDeleted(db, id);
        else await handleOrganizationDeleted(id);

        return { received: true };
      } catch (err) {
        // Never the message: a failed query's carries its params
        console.error(
          `[IDP Webhook] ${eventType} for ${id} failed, Vortex will retry:`,
          describeError(err),
        );
        return status(500, { error: "Internal Server Error" });
      }
    },
    { parse: "text" },
  );

/** IDP webhook receiver, signed with `AUTH_WEBHOOK_SECRET` */
const idpWebhook = createIdpWebhook({
  db: dbPool,
  secret: AUTH_WEBHOOK_SECRET,
});

export default idpWebhook;
