import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia } from "elysia";

import { BILLING_WEBHOOK_SECRET } from "lib/config/env.config";
import { billing } from "lib/providers";

interface BillingWebhookPayload {
  eventType: string;
  entityType: string;
  entityId: string;
  productId: string;
  featureKey?: string;
  value?: unknown;
  version: number;
  timestamp: string;
  billingAccountId?: string;
}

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

/** Entitlement events this route acts on */
const ENTITLEMENT_EVENTS = new Set([
  "entitlement.created",
  "entitlement.updated",
  "entitlement.deleted",
]);

/**
 * Build `POST /billing` (mounted under `/webhooks`): entitlement change events
 * from the billing service, signed in `x-billing-signature` (hex HMAC-SHA256
 * of the raw body), which invalidate the local billing cache for the entity.
 *
 * Unsigned or wrongly signed deliveries are a 401, an unset
 * `BILLING_WEBHOOK_SECRET` a 503 (never processed unverified), and an
 * entitlement event without its entity a 400
 */
export const createBillingWebhook = (secret: string | undefined) =>
  new Elysia().post(
    "/billing",
    ({ body: rawBody, request, status }) => {
      // Fail closed: without a secret the caller cannot be authenticated
      if (!secret) {
        console.warn(
          "BILLING_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
        );
        return status(503, { error: "Webhook secret not configured" });
      }

      // The signature covers the raw bytes, so take the body as text: the
      // global rate limiter's hook makes Elysia parse a JSON body before this
      // runs, after which `request.text()` fails with "Body already used"
      const body = typeof rawBody === "string" ? rawBody : "";
      const signature = request.headers.get("x-billing-signature");

      if (!signature || !verifySignature(body, signature, secret))
        return status(401, { error: "Invalid signature" });

      let event: Partial<BillingWebhookPayload>;
      try {
        event = JSON.parse(body);
      } catch {
        return status(400, { error: "Invalid body" });
      }

      if (typeof event !== "object" || event === null || Array.isArray(event))
        return status(400, { error: "Invalid body" });

      if (!ENTITLEMENT_EVENTS.has(String(event.eventType)))
        return { received: true };

      const { entityType, entityId } = event;
      if (typeof entityType !== "string" || typeof entityId !== "string")
        return status(400, { error: "Invalid entity" });

      billing.invalidateCache?.(entityType, entityId);

      return { received: true };
    },
    { parse: "text" },
  );

/** Billing webhook receiver, signed with `BILLING_WEBHOOK_SECRET` */
const billingWebhook = createBillingWebhook(BILLING_WEBHOOK_SECRET);

export default billingWebhook;
