import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { resolveAccessTokenMode } from "@omnidotdev/providers/graphql";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { AUTH_AUDIENCES, AUTH_BASE_URL } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { createApiAccessTokenVerifier } from "lib/graphql/plugins/authentication.plugin";
import { deleteAccountData } from "lib/idp/accountDeletion";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER,
} from "test/setup/mswServer";
import { makeYogaServer } from "test/util/server";

import type { AccessTokenVerifier } from "@omnidotdev/providers/graphql";

afterEach(() => {
  mswServer.resetHandlers();
});

describe("GraphQL auth via useAuth", () => {
  test("throws error if user is not authenticated", async () => {
    const yoga = makeYogaServer();

    const query = /* GraphQL */ `
      {
        users {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    expect(res.status).toBe(401);

    const json = await res.json();

    expect(json.errors).toBeDefined();
    expect(json.errors[0].message).toBe("Unauthorized field or type");
  });

  test("inserts or updates user on first authenticated request", async () => {
    const yoga = makeYogaServer({
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });

    const query = /* GraphQL */ `
      {
        users {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    const json = await res.json();

    expect(json.errors).toBeUndefined();
  });
});

describe("deleted accounts", () => {
  const usersOf = async (identityProviderId: string) =>
    (
      await globalThis.__TEST_DATABASE__.pool.query(
        `select id from "user" where identity_provider_id = $1`,
        [identityProviderId],
      )
    ).rows;

  /**
   * A token for a fresh account of this test's own, so its deletion record
   * touches no other test. Userinfo answers for the same subject, which the
   * verifier checks against the token
   */
  const tokenFor = (sub: string) => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ sub, email: TEST_USER.email }),
      ),
    );

    return generateTestToken({ sub, jti: crypto.randomUUID() });
  };

  test("a token still valid after the account's deletion cannot create its user again", async () => {
    const sub = crypto.randomUUID();
    const { verifier } = makeVerifier("enforce");

    expect((await request(await tokenFor(sub), verifier)).status).toBe(200);
    expect(await usersOf(sub)).toHaveLength(1);

    // What `user.deleted` runs
    expect(await deleteAccountData(dbPool, sub)).toBe(true);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await request(await tokenFor(sub), verifier)).status).toBe(401);

      // One line, and no id in it
      const refusals = warn.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((line) => line.includes("Sign-in refused"));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).not.toContain(sub);
    } finally {
      warn.mockRestore();
    }
    expect(await usersOf(sub)).toHaveLength(0);
  });

  test("an existing user's request opens no guard transaction", async () => {
    const sub = crypto.randomUUID();
    const { verifier } = makeVerifier("enforce");
    expect((await request(await tokenFor(sub), verifier)).status).toBe(200);

    const transaction = spyOn(globalThis.__TEST_DATABASE__.db, "transaction");
    try {
      expect((await request(await tokenFor(sub), verifier)).status).toBe(200);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
    expect(await usersOf(sub)).toHaveLength(1);
  });

  test("a deleted account the product never saw is refused at its first sign-in", async () => {
    const sub = crypto.randomUUID();
    const { verifier } = makeVerifier("enforce");

    expect(await deleteAccountData(dbPool, sub)).toBe(false);

    expect((await request(await tokenFor(sub), verifier)).status).toBe(401);
    expect(await usersOf(sub)).toHaveLength(0);
  });
});

/** An example first-party client whose opaque tokens the API accepts */
const OWN_CLIENT_ID = "template-app-client";

/**
 * The verifier as the API builds it, with an example client id, the given mode
 * and a logger that records the warnings for tokens accepted only because of
 * `log` mode. It shares the API's userinfo cache, which the organizations
 * plugin reads
 */
const makeVerifier = (mode: "log" | "enforce") => {
  const warnings: string[] = [];
  const verifier = createApiAccessTokenVerifier({
    mode,
    clientIds: OWN_CLIENT_ID,
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  });

  return { verifier, warnings };
};

/** Run a GraphQL query with a bearer token through the given verifier */
const request = (token: string, verifier?: AccessTokenVerifier) =>
  makeYogaServer({
    headers: { authorization: `Bearer ${token}` },
    verifier,
  }).fetch("http://test/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ users { nodes { id } } }" }),
  });

/** Fake userinfo that names each opaque token's client and counts its calls */
const userinfoWithClients = (clients: Record<string, string> = {}) => {
  const counter = { calls: 0 };
  mswServer.use(
    http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, ({ request }) => {
      counter.calls++;
      const token = (request.headers.get("authorization") ?? "").slice(7);
      return HttpResponse.json({
        sub: TEST_USER.id,
        email: TEST_USER.email,
        name: TEST_USER.name,
        azp: clients[token],
      });
    }),
  );

  return counter;
};

describe("access token audience and client", () => {
  test("accepts this API's JWT in enforce mode", async () => {
    const { verifier, warnings } = makeVerifier("enforce");
    const token = await generateTestToken({
      sub: TEST_USER.id,
      jti: crypto.randomUUID(),
    });

    const res = await request(token, verifier);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  for (const audience of [
    "https://api.keystone.omni.dev",
    "https://mcp.runa.omni.dev/",
  ]) {
    test(`accepts a JWT for ${audience} with a warning in log mode, refuses it in enforce`, async () => {
      const token = await generateTestToken({
        sub: TEST_USER.id,
        aud: [audience, `${AUTH_BASE_URL}/oauth2/userinfo`],
        azp: "another-client",
        jti: crypto.randomUUID(),
      });

      const log = makeVerifier("log");
      const accepted = await request(token, log.verifier);
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).errors).toBeUndefined();
      expect(log.warnings).toHaveLength(1);
      expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(log.warnings[0]).toContain(audience);

      const userinfo = userinfoWithClients();
      const enforce = makeVerifier("enforce");
      expect((await request(token, enforce.verifier)).status).toBe(401);
      expect(userinfo.calls).toBe(0);
    });
  }

  test("accepts an opaque token from the API's own client in enforce mode", async () => {
    const token = `opaque-${crypto.randomUUID()}`;
    userinfoWithClients({ [token]: OWN_CLIENT_ID });
    const { verifier, warnings } = makeVerifier("enforce");

    const res = await request(token, verifier);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("logs an opaque token from another client in log mode, refuses it in enforce", async () => {
    const logToken = `opaque-${crypto.randomUUID()}`;
    const enforceToken = `opaque-${crypto.randomUUID()}`;
    userinfoWithClients({
      [logToken]: "another-product-client",
      [enforceToken]: "another-product-client",
    });

    const log = makeVerifier("log");
    expect((await request(logToken, log.verifier)).status).toBe(200);
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(log.warnings[0]).toContain("another-product-client");

    const enforce = makeVerifier("enforce");
    expect((await request(enforceToken, enforce.verifier)).status).toBe(401);
  });

  test("with no client ids, logs an opaque token in log mode and refuses it in enforce", async () => {
    const logToken = `opaque-${crypto.randomUUID()}`;
    const enforceToken = `opaque-${crypto.randomUUID()}`;
    const userinfo = userinfoWithClients({
      [logToken]: "another-product-client",
      [enforceToken]: "another-product-client",
    });
    const unbound = (mode: "log" | "enforce") => {
      const messages: string[] = [];
      const record = (message: string) => messages.push(message);
      const verifier = createApiAccessTokenVerifier({
        mode,
        clientIds: undefined,
        logger: { info: () => {}, warn: record, error: record },
      });
      return { verifier, messages };
    };

    const log = unbound("log");
    expect((await request(logToken, log.verifier)).status).toBe(200);
    expect(log.messages.some((m) => m.includes("AUTH_CLIENT_IDS"))).toBe(true);
    expect(
      log.messages.some(
        (m) =>
          m.includes("INVALID_TOKEN_CLIENT") &&
          m.includes("another-product-client"),
      ),
    ).toBe(true);
    expect(userinfo.calls).toBe(1);

    const enforce = unbound("enforce");
    expect(enforce.messages.some((m) => m.includes("AUTH_CLIENT_IDS"))).toBe(
      true,
    );
    expect((await request(enforceToken, enforce.verifier)).status).toBe(401);
    expect(userinfo.calls).toBe(1);
  });

  test("refuses a JWT not signed with EdDSA in log mode without calling userinfo", async () => {
    const userinfo = userinfoWithClients();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/jwks`, () =>
        HttpResponse.json({
          keys: [{ ...jwk, kid: "rsa-key", alg: "RS256", use: "sig" }],
        }),
      ),
    );
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      sub: TEST_USER.id,
      aud: [...AUTH_AUDIENCES, `${AUTH_BASE_URL}/oauth2/userinfo`],
      scope: "openid profile email organization",
      jti: crypto.randomUUID(),
    })
      .setProtectedHeader({ alg: "RS256", kid: "rsa-key" })
      .setIssuer(AUTH_BASE_URL)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
    const { verifier } = makeVerifier("log");

    expect((await request(token, verifier)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("refuses an ID token in enforce mode without calling userinfo", async () => {
    const userinfo = userinfoWithClients();
    const idToken = await generateTestToken({
      sub: TEST_USER.id,
      aud: OWN_CLIENT_ID,
      scope: undefined,
      jti: crypto.randomUUID(),
    });
    const { verifier } = makeVerifier("enforce");

    expect((await request(idToken, verifier)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("runs in log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    expect(process.env.AUTH_AUDIENCE_MODE).toBeUndefined();
    expect(resolveAccessTokenMode(undefined)).toBe("log");

    // The plugin as the API builds it accepts another API's JWT
    const token = await generateTestToken({
      sub: TEST_USER.id,
      aud: ["https://api.keystone.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
      jti: crypto.randomUUID(),
    });
    const res = await request(token);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
  });

  test("a userinfo outage leaves the caller signed out, not a server error", async () => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );
    const { verifier } = makeVerifier("enforce");

    expect((await request(`opaque-${crypto.randomUUID()}`, verifier)).status).toBe(
      401,
    );
  });
});
