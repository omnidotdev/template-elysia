import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";

import { cors } from "@elysiajs/cors";
import { deletedIdentityHash } from "@omnidotdev/providers/deleted-identity";
import { Elysia } from "elysia";

import { corsAllowedOrigins } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { createIdpWebhook } from "lib/idp/webhooks";
import { createBillingWebhook } from "lib/providers/billing/webhooks";
import { globalRateLimit } from "lib/rateLimit/clientKey";
import webhooks from "webhooks";

import type { AnyElysia } from "elysia";

/**
 * The webhooks mounted the way the server mounts them: CORS, then the global
 * rate limiter, whose hook reads the body so Elysia parses it before the route
 * runs, then the `/webhooks` group. A route that reads `request.text()` there
 * fails every delivery with "Body already used"
 */

// Must match the secrets set in test/setup/testEnv.ts
const IDP_SECRET = "test-idp-webhook-secret";
const BILLING_SECRET = "test-billing-webhook-secret";

const DELETED_SUB = "50000000-0000-4000-8000-00000000000a";
const OTHER_SUB = "50000000-0000-4000-8000-00000000000b";

/** The server's global plugins in front of `routes` */
const mount = (routes: AnyElysia) =>
  new Elysia()
    .use(cors({ origin: corsAllowedOrigins, methods: ["GET", "POST"] }))
    .use(globalRateLimit())
    .use(routes);

const app = mount(webhooks);

const sign = (body: string, secret: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

const deliver = (
  path: "idp" | "billing",
  body: string,
  signature?: string,
  target = app,
) =>
  target.handle(
    new Request(`http://localhost/webhooks/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(signature
          ? { [path === "idp" ? "x-idp-signature" : "x-billing-signature"]: signature }
          : {}),
      },
      body,
    }),
  );

const deliverIdp = (event: Record<string, unknown>, target = app) => {
  const body = JSON.stringify(event);
  return deliver("idp", body, sign(body, IDP_SECRET), target);
};

const userDeleted = {
  eventType: "user.deleted",
  userId: DELETED_SUB,
  deletedAt: "2026-12-26T00:00:00.000Z",
  timestamp: "2026-12-26T00:00:00.000Z",
};

const query = async <T extends Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
) => (await globalThis.__TEST_DATABASE__.pool.query<T>(text, values)).rows;

/** Row counts of every table a deletion touches, to show a rerun is a no-op */
const snapshot = async () =>
  (
    await query(
      `select
        (select count(*)::int from "user") as users,
        (select count(*)::int from post) as posts,
        (select count(*)::int from deleted_identity) as "deletedIdentities"`,
    )
  )[0];

let deletedId: string;
let otherId: string;

beforeEach(async () => {
  await query(`truncate table "user", post, deleted_identity cascade`);

  const insertUser = async (sub: string) =>
    (
      await query<{ id: string }>(
        `insert into "user" (identity_provider_id) values ($1) returning id`,
        [sub],
      )
    )[0]?.id as string;

  deletedId = await insertUser(DELETED_SUB);
  otherId = await insertUser(OTHER_SUB);

  await query(
    "insert into post (title, author_id) values ('mine', $1), ('theirs', $2)",
    [deletedId, otherId],
  );
});

describe("POST /webhooks/idp", () => {
  test("user.deleted deletes the account's user and its posts", async () => {
    const res = await deliverIdp(userDeleted);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(
      await query(`select 1 from "user" where id = $1`, [deletedId]),
    ).toHaveLength(0);
    expect(
      await query("select 1 from post where author_id = $1", [deletedId]),
    ).toHaveLength(0);
    expect(
      await query("select 1 from post where author_id = $1", [otherId]),
    ).toHaveLength(1);
  });

  test("user.deleted records the account by hash, never its id", async () => {
    await deliverIdp(userDeleted);

    const recorded = await query<{ identity_hash: string }>(
      "select identity_hash from deleted_identity",
    );

    expect(recorded).toEqual([
      { identity_hash: deletedIdentityHash(DELETED_SUB) },
    ]);
    expect(JSON.stringify(recorded)).not.toContain(DELETED_SUB);
  });

  test("a user.deleted redelivery changes nothing", async () => {
    await deliverIdp(userDeleted);
    const after = await snapshot();

    const res = await deliverIdp(userDeleted);

    expect(res.status).toBe(200);
    expect(await snapshot()).toEqual(after);
  });

  test("an account the product never saw is recorded and acknowledged", async () => {
    const before = await snapshot();

    const res = await deliverIdp({ ...userDeleted, userId: "not-a-uuid" });

    expect(res.status).toBe(200);
    expect(await snapshot()).toEqual({
      ...before,
      deletedIdentities: (before?.deletedIdentities as number) + 1,
    });
  });

  test("organization.deleted is acknowledged", async () => {
    const res = await deliverIdp({
      eventType: "organization.deleted",
      organizationId: "org_1",
    });

    expect(res.status).toBe(200);
  });

  test("a signed deletion without its id is a 400", async () => {
    const before = await snapshot();

    for (const eventType of ["user.deleted", "organization.deleted"]) {
      const res = await deliverIdp({ eventType });

      expect(res.status).toBe(400);
    }
    expect(await snapshot()).toEqual(before);
  });

  test("an unsigned delivery is a 401", async () => {
    const before = await snapshot();

    const res = await deliver("idp", JSON.stringify(userDeleted));

    expect(res.status).toBe(401);
    expect(await snapshot()).toEqual(before);
  });

  test("a wrongly signed delivery is a 401", async () => {
    const before = await snapshot();
    const body = JSON.stringify(userDeleted);

    const res = await deliver("idp", body, sign(body, "other-secret"));

    expect(res.status).toBe(401);
    expect(await snapshot()).toEqual(before);
  });

  test("with no secret every delivery is refused with 503", async () => {
    const before = await snapshot();
    const unconfigured = mount(
      new Elysia({ prefix: "/webhooks" }).use(
        createIdpWebhook({ db: dbPool, secret: undefined }),
      ),
    );

    const res = await deliverIdp(userDeleted, unconfigured);

    expect(res.status).toBe(503);
    expect(await snapshot()).toEqual(before);
  });

  test("a failed deletion is a 500 that logs no query or params", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    await query(`alter table "user" rename to user_moved`);

    try {
      const res = await deliverIdp(userDeleted);

      expect(res.status).toBe(500);
      const logged = errorSpy.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("Vortex will retry");
      expect(logged).not.toContain("does not exist");
      expect(logged).not.toContain("delete from");
    } finally {
      await query(`alter table user_moved rename to "user"`);
      errorSpy.mockRestore();
    }
  });
});

describe("POST /webhooks/billing", () => {
  const entitlementUpdated = JSON.stringify({
    eventType: "entitlement.updated",
    entityType: "organization",
    entityId: "org_1",
    productId: "template",
    version: 1,
    timestamp: "2026-12-26T00:00:00.000Z",
  });

  test("a signed entitlement event is verified and handled", async () => {
    const res = await deliver(
      "billing",
      entitlementUpdated,
      sign(entitlementUpdated, BILLING_SECRET),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  test("a signed entitlement event without its entity is a 400", async () => {
    const body = JSON.stringify({ eventType: "entitlement.updated" });

    const res = await deliver("billing", body, sign(body, BILLING_SECRET));

    expect(res.status).toBe(400);
  });

  test("an unsigned or wrongly signed delivery is a 401", async () => {
    expect((await deliver("billing", entitlementUpdated)).status).toBe(401);
    expect(
      (
        await deliver(
          "billing",
          entitlementUpdated,
          sign(entitlementUpdated, "other-secret"),
        )
      ).status,
    ).toBe(401);
  });

  test("with no secret every delivery is refused with 503", async () => {
    const unconfigured = mount(
      new Elysia({ prefix: "/webhooks" }).use(createBillingWebhook(undefined)),
    );

    const res = await deliver(
      "billing",
      entitlementUpdated,
      sign(entitlementUpdated, BILLING_SECRET),
      unconfigured,
    );

    expect(res.status).toBe(503);
  });
});
